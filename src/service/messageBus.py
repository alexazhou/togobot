from __future__ import annotations

import asyncio
import inspect
import logging
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List

from constants import MessageBusTopic
from model.coreModel.serviceStatus import ServiceStatusInfo
from service import serviceUtil

logger = logging.getLogger(__name__)


@dataclass
class EventBusMessage:
    topic: MessageBusTopic
    payload: Dict[str, Any] = field(default_factory=dict)
    event_id: int | None = field(default=None, init=False)  # 由 publish 自动设置，None 表示未发布


_subscribers: Dict[MessageBusTopic, List[Callable[[EventBusMessage], None]]] = {}
_event_id_counter: int = 0

s_status = ServiceStatusInfo(name="messageBus")


def _next_event_id() -> int:
    global _event_id_counter
    _event_id_counter += 1
    return _event_id_counter


def subscribe(topic: MessageBusTopic, callback: Callable[[EventBusMessage], None]) -> None:
    """订阅指定主题（幂等去重），callback 接收 EventBusMessage 对象。"""
    callbacks = _subscribers.setdefault(topic, [])
    if callback not in callbacks:
        callbacks.append(callback)


def subscribe_many(topics: list[MessageBusTopic], callback: Callable[[EventBusMessage], None]) -> None:
    """一次订阅多个主题，callback 接收 EventBusMessage 对象。"""
    for topic in topics:
        subscribe(topic, callback)


def unsubscribe(topic: MessageBusTopic, callback: Callable[[EventBusMessage], None]) -> None:
    """取消订阅指定主题。"""
    callbacks: List[Callable[[EventBusMessage], None]] = _subscribers.get(topic, [])
    if callback in callbacks:
        callbacks.remove(callback)


def unsubscribe_many(topics: list[MessageBusTopic], callback: Callable[[EventBusMessage], None]) -> None:
    """一次取消多个主题的订阅。"""
    for topic in topics:
        unsubscribe(topic, callback)


def publish(topic: MessageBusTopic, **payload: Any) -> None:
    """向指定主题的所有订阅者投递消息。

    回调统一在当前运行中的 asyncio 事件循环里异步调度，避免慢订阅者阻塞发布链路。
    必须在事件循环线程内调用（即协程或由事件循环直接驱动的同步代码中）。
    跨线程调用请使用 loop.call_soon_threadsafe。
    """
    loop = asyncio.get_running_loop()  # 非事件循环线程调用时此处即抛 RuntimeError，call_soon 不是 thread-safe
    msg = EventBusMessage(topic=topic, payload=payload)
    msg.event_id = _next_event_id()
    logger.info(f"[messageBus] publish event_id={msg.event_id} topic={topic.name}, payload={payload}")
    callbacks = list(_subscribers.get(topic, []))

    for cb in callbacks:
        loop.call_soon(_invoke_callback, cb, msg)


async def publish_sync(topic: MessageBusTopic, **payload: Any) -> None:
    """向指定主题的所有订阅者投递消息，并在当前协程中顺序 await 所有异步订阅者完成。

    用于需要强一致落库的领域事件（如 `ROOM_TURN_SCHEDULED`），既保持发布方与订阅方完全解耦，
    又消除纯异步投递带来的竞态窗口。订阅者抛异常时记录日志并**原样向外抛出**（调用方必须知道
    这次「强一致落库」没做成），后续订阅者不再执行。
    """
    msg = EventBusMessage(topic=topic, payload=payload)
    msg.event_id = _next_event_id()
    logger.info(f"[messageBus] publish_sync event_id={msg.event_id} topic={topic.name}, payload={payload}")
    callbacks = list(_subscribers.get(topic, []))

    for cb in callbacks:
        callback_name = getattr(cb, "__name__", repr(cb))
        try:
            result = cb(msg)
            if inspect.isawaitable(result):
                await result
        except Exception as e:
            logger.error(
                f"[messageBus] publish_sync event_id={msg.event_id} topic={msg.topic} callback={callback_name} 异常: {e}"
            )
            raise


def _invoke_callback(callback: Callable[[EventBusMessage], None], msg: EventBusMessage) -> None:
    callback_name = getattr(callback, "__name__", repr(callback))
    try:
        result = callback(msg)
        if inspect.isawaitable(result):
            asyncio.create_task(result, name=f"mb-{msg.event_id}-{callback_name}")
    except Exception as e:
        logger.error(f"[messageBus] event_id={msg.event_id} topic={msg.topic} callback={callback_name} 异常: {e}")


def _reset() -> None:
    """纯资源清理：正常 shutdown 与启动失败回滚共用；幂等。"""
    global _event_id_counter
    _subscribers.clear()
    _event_id_counter = 0


@serviceUtil.service_start_wrapper(s_status, on_error=_reset)
async def startup() -> None:
    """初始化消息总线，须在各模块 subscribe 前调用。"""
    global _subscribers, _event_id_counter
    _subscribers = {}
    _event_id_counter = 0


@serviceUtil.service_stop_wrapper(s_status)
async def shutdown() -> None:
    """清空所有订阅，程序退出前调用。"""
    _reset()