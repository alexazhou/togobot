import logging
from typing import Any

from constants import RoleTemplateType
from dal.db import gtAgentManager, gtRoleTemplateManager
from model.coreModel.serviceStatus import ServiceStatusInfo
from model.dbModel.gtRoleTemplate import GtRoleTemplate
from service import serviceUtil
import toolResult

logger = logging.getLogger(__name__)

s_status = ServiceStatusInfo(name="roleTemplateService")


@serviceUtil.service_start_wrapper(s_status)
async def startup() -> None:
    return None


async def save_role_template(role_template: GtRoleTemplate) -> GtRoleTemplate:
    """保存 role template。存在则全字段更新，不存在则创建。"""
    saved = await gtRoleTemplateManager.save_role_template(role_template)
    logger.info("Role template '%s' 已保存", role_template.name)
    return saved


async def delete_role_template_by_name(role_name: str) -> dict:
    """按名称删除角色模板——「删除角色模板」这条业务规则的**唯一实现**。

    规则（顺序固定，与下沉前 `tools.delete_role_template` 完全一致）：
    1. 模板不存在 → `NOT_FOUND`；
    2. `SYSTEM` 类型 → `PERMISSION_DENIED`（内置模板只读）。**先于**引用校验：
       否则 SYSTEM 模板被引用时对外会说「正在被使用」，而不是「不允许删除」；
    3. 被任意 Agent 引用（**不看在职/离岗**，见 `gtAgentManager.get_agents_by_role_template`）
       → 拒绝，并列出引用者；
    4. 以上都通过 → 执行删除。

    数据访问全部经 DAL（`gtRoleTemplateManager` / `gtAgentManager`），本函数不含 ORM 查询。

    返回结构与原工具返回体逐字段一致（`success` / `message` / `role_template` / `agents`），
    供工具层 `delete_role_template`、console `role rm` 与前端复用。

    Args:
        role_name: 角色模板名称（前后空白会被忽略，沿用下沉前工具层的 `.strip()` 口径）
    """
    normalized_name = role_name.strip()
    template = await gtRoleTemplateManager.get_role_template_by_name(normalized_name)
    if template is None:
        # 文案回显入参原文（与下沉前一致：查找用归一化名，提示给用户看的是他传进来的字符串）。
        return toolResult.failure(f"未找到角色模板: {role_name}", toolResult.NOT_FOUND)
    if template.type == RoleTemplateType.SYSTEM:
        return toolResult.failure(f"SYSTEM 角色模板 {template.name} 不允许通过工具删除。", toolResult.PERMISSION_DENIED)

    referenced_agents = await gtAgentManager.get_agents_by_role_template(template.id)
    if referenced_agents:
        agents: list[dict[str, Any]] = [
            {"name": agent.name, "team_id": agent.team_id} for agent in referenced_agents
        ]
        agent_names = ", ".join(agent.name for agent in referenced_agents)
        return {
            "success": False,
            "message": f"角色模板 {template.name} 正在被以下 Agent 使用，无法删除: {agent_names}",
            "agents": agents,
        }

    await gtRoleTemplateManager.delete_role_template(template.id)
    logger.info("角色模板 '%s'（id=%s）已删除", template.name, template.id)
    return {
        "success": True,
        "message": f"已删除角色模板 {template.name}。",
        "role_template": {"id": template.id, "name": template.name},
    }


@serviceUtil.service_stop_wrapper(s_status)
async def shutdown() -> None:
    return None
