import os
from constants import DriverType
from controller.baseController import BaseHandler
from util import configUtil
import appPaths


class ConfigHandler(BaseHandler):
    """GET /config/frontend.json - 获取前端所需的全局配置"""

    async def get(self) -> None:
        app_config = configUtil.get_app_config()
        setting = app_config.setting

        # 提取 driver 类型列表
        driver_types = [
            {"name": dt.name, "description": _get_driver_description(dt)}
            for dt in DriverType
        ]

        # 构建模型槽位选项
        dm = setting.default_models
        model_slots = [
            {"key": "primary", "value": dm.primary},
            {"key": "lite", "value": dm.lite},
            {"key": "advanced", "value": dm.advanced},
            {"key": "vision", "value": dm.vision},
        ]

        # 上下文配置默认值与可用性配置默认值（未设置时使用的值）
        from util.configUtil.configTypes import LlmAvailabilityConfig, LlmContextConfig
        context_config_defaults = LlmContextConfig().model_dump(mode="json")
        availability_config_defaults = LlmAvailabilityConfig().model_dump(mode="json")

        # 可用模型清单（只读、**不含任何密钥**）：供前端「模型」下拉直接选供应商的具体模型。
        # 与 `llmService.resolve_model` 的 `模型名@供应商` 取值格式配套；只列**启用中**的 provider
        # 与其**启用中**的模型——禁用条目一旦被选中，运行时解析会失败（#482）。
        available_models = [
            {
                "provider": provider.name,
                "model": model.name,
                # 输入模态（text/image/audio/video）：前端模型选择器统一显示 T/I/A/V 徽标。
                "input": [item.value for item in model.input],
            }
            for provider in setting.llm_providers
            if provider.enable
            for model in provider.models
            if model.enabled
        ]

        self.return_json({
            "driver_types": driver_types,
            "model_slots": model_slots,
            "available_models": available_models,
            "context_config_defaults": context_config_defaults,
            "availability_config_defaults": availability_config_defaults,
            "demo_mode": setting.demo_mode,
        })


class DirectoriesHandler(BaseHandler):
    """GET /config/directories.json - 获取系统目录配置"""

    async def get(self) -> None:
        demo_mode = configUtil.get_app_config().setting.demo_mode
        if demo_mode.hide_sensitive:
            directories = {
                "storage_root": "",
                "config_dir": "",
                "workspace_dir": "",
                "data_dir": "",
                "log_dir": "",
            }
        else:
            directories = {
                "storage_root": appPaths.STORAGE_ROOT,
                "config_dir": appPaths.CONFIG_DIR,
                "workspace_dir": appPaths.WORKSPACE_ROOT,
                "data_dir": appPaths.DATA_DIR,
                "log_dir": appPaths.LOGS_DIR,
            }
        self.return_json({
            **directories,
            "demo_mode": configUtil.get_app_config().setting.demo_mode,
        })


def _get_driver_description(driver_type: DriverType) -> str:
    descriptions = {
        DriverType.NATIVE: "只能调度，分配任务，无法访问本机",
        DriverType.CLAUDE_SDK: "早期实验驱动，调用 claude code",
        DriverType.TSP: "全能驱动，可访问文件系统，执行命令",
    }
    return descriptions.get(driver_type, "")
