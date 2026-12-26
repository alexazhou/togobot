# Import 规范

## 分组顺序

每个文件的 import 分三组，组间用空行隔开：

```
# 第一组：系统标准库
import asyncio
import logging
import os
from datetime import datetime
from typing import Dict, List, Optional

# 第二组：第三方包（pip install 的依赖）
import aiohttp
from pydantic import BaseModel

# 第三组：项目内部包
from route import xxx
from controller.xxx import xxx
from util import llmApiUtil, configUtil  # util 模块统一用一行引入
from dal.db import gtAgentManager, gtTeamManager
from model.xxx import ...
from service import agentService, roomService, schedulerService  # service 模块直接按模块名引入
from service.xxx import SpecificClass                            # 具体类可单独一行
from constants import XxxEnum, XxxDataclass                      # constants 放最后
```

## 规则说明

1. **标准库优先**：`import` 形式和 `from ... import` 形式均可，按字母序排列。

2. **第三方包次之**：仅包含通过 `pip` 安装的依赖（如 `aiohttp`、`pydantic`、`tornado`）。若当前文件无第三方依赖，省略该组。

3. **内部包放最后**，按以下子顺序排列：
   - `route` & `controller.*`：路由与控制层
   - `util`：工具层，**统一用一行** `from util import ...` 引入
   - `dal.*`：数据访问层（如 `from dal.db import gtAgentManager, gtTeamManager`）
   - `model.*`：数据层，纯数据定义
   - `service`：服务层模块，**直接按原模块名**通过 `from service import ...` 引入，不使用自定义别名
   - `service.XxxClass`：若需导入服务层中的具体类，紧跟在 `from service import ...` 之后
   - `constants`：枚举与常量，**始终放在最后一行**

## service 模块导入约定

所有 `service` 模块均直接使用原始模块名导入，不强制或额外起别名（如 `agentService`、`roomService`、`schedulerService`、`funcToolService`、`llmService`、`teamService`、`taskService` 等）。

## 示例

```python
# 标准库
import asyncio
import logging
from typing import Dict, List, Optional

# 第三方包
import tornado.web

# 内部包
from route import application
from controller.agentController import AgentListHandler
from util import llmApiUtil, configUtil
from dal.db import gtAgentManager
from model.coreModel.gtCoreChatModel import ChatMessage
from service import agentService, roomService, funcToolService
from service.agentService import Agent
from constants import TurnStepResult
```

