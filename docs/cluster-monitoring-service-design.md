# Cluster Monitoring Stack Service 设计

## 1. 背景与目标

`llm-d-monitoring-enable.md` 描述了完整的 llm-d monitoring 启用流程。本设计先实现其中的 **cluster monitoring stack service**：维护由 llm-d 上游脚本
`guides/recipes/observability/install-prometheus-grafana.sh` 创建的 Prometheus、Grafana 及相关 Kubernetes 资源。

这里的 **cluster stack** 专指集群级 Prometheus/Grafana 基础设施，不代表某个 llm-d guide 实例的 monitoring。后续将增加独立的
**deployment monitoring service**，管理一个 namespace 中通过 llm-d guides 部署的实例及其 ServiceMonitor、PodMonitor、抓取目标和业务指标。

MVP 目标：

1. Prism 能识别当前 Kubernetes 集群中的 monitoring stack 是否存在。
2. 页面以 5 秒间隔刷新组件状态，展示 `ready`、`degraded`、`absent` 等聚合结果。
3. stack 不存在时，用户可以从 Prism 调用上游脚本部署。
4. 部署作为异步任务执行，前端可以持续查看阶段、日志和最终结果。
5. 后端提供明确的 Pydantic DTO、稳定的错误码和可测试的 Kubernetes 命令边界。

MVP 不包含：

- llm-d workload namespace 中 ServiceMonitor、PodMonitor 和 router Helm values 的创建。
- Prometheus 指标查询、Grafana dashboard 嵌入和 tracing 管理。
- 自动卸载、自动修复 degraded stack 或自动升级已有 Helm release。
- 用户提交任意脚本路径、命令参数或 kubeconfig 文件路径。

## 2. 上游脚本约束

设计以 llm-d `main` 分支当前脚本行为为准：

- 默认 namespace 为 `llm-d-monitoring`。
- Helm release 固定为 `llmd`。
- 安装 chart 为 `prometheus-community/kube-prometheus-stack`。
- 默认 central mode，Prometheus 跨 namespace 发现 ServiceMonitor、PodMonitor 和 PrometheusRule。
- 支持 individual mode、TLS、指定 namespace、指定 kubeconfig 和仅安装 CRD。
- 安装时会加载 llm-d dashboards。
- 如果集群已有 Prometheus Operator 或 node-exporter，脚本可能复用或禁用对应组件，因此不能把“本 namespace 中没有 operator/node-exporter”直接判断为故障。
- 脚本发现 `llmd` release 已存在时直接返回，不负责修复或升级。
- OpenShift 使用内置 user workload monitoring，脚本不会安装该 stack；MVP 将其报告为 `unsupported`，不展示安装按钮。

上游脚本不会复制到 Prism 中。运行时由环境变量指向一个受信任、版本受控的 llm-d checkout：

```text
LLM_D_REPO_ROOT=/path/to/llm-d
```

后端只允许执行固定相对路径
`${LLM_D_REPO_ROOT}/guides/recipes/observability/install-prometheus-grafana.sh`，并在启动或 preflight 阶段验证文件存在、位于 repo root 内且可执行。Prism 不在请求期间下载远程脚本。

## 3. 总体架构

```mermaid
flowchart LR
    UI[Cluster Monitoring 页面] -->|GET status，每 5 秒| BFF[Express API proxy]
    UI -->|POST install / GET operation| BFF
    BFF --> API[FastAPI monitoring.cluster_stack]
    API --> SR[Status Reader]
    API --> OR[Operation Runner]
    SR --> K[kubectl / helm，只读命令]
    OR --> S[受信任的 llm-d install script]
    S --> C[Kubernetes cluster]
    K --> C
```

后端模块：

```text
llm_d_bench/monitoring/
  __init__.py
  kubernetes.py                 # 两类服务共享的安全 kubectl/helm 执行边界
  cluster_stack/
    __init__.py
    errors.py                   # cluster stack 领域错误
    models.py                   # ClusterStack* API DTO
    discovery.py                # Prometheus/Grafana stack 资源发现
    operations.py               # stack 安装任务、日志、并发控制
    service.py
    router.py
    test_*.py
  guide_deployments/            # 后续实现，不与 Kubernetes Deployment 类型混淆
    __init__.py
    errors.py
    models.py                   # DeploymentMonitoring* API DTO
    discovery.py                # guide 实例、monitor CR 和 scrape target 发现
    operations.py               # 启用/修复某个 deployment 的 monitoring
    service.py
    router.py
    test_*.py
```

`llm_d_bench/api/main.py` 分别注册 `cluster_stack.router` 和未来的
`guide_deployments.router`。二者只共享通用 Kubernetes 执行设施，不共享状态机、DTO 或领域 service，避免 cluster stack 的 Helm release 状态与 guide deployment 的监控启用状态相互污染。

API namespace 固定分层：

```text
/api/monitoring/cluster-stack/...   # Prometheus/Grafana 基础栈
/api/monitoring/deployments/...     # 后续：单 namespace 的 llm-d guide 实例
```

Express 新增通用的 `server/monitoring.ts`，代理 `/api/monitoring/*` 到 FastAPI 服务；鉴权沿用 Simulation operator 策略，本地开发可通过现有的
`SIMULATION_ALLOW_UNAUTHENTICATED=true` 放行，生产环境要求 `X-Prism-Github-Token` 且权限为 `user` 或 `admin`。后续应将该开关重命名为通用 operator 开关并保留兼容。

### 3.1 两类 monitoring service 的职责边界

| 维度 | Cluster monitoring stack | Deployment monitoring |
|---|---|---|
| 管理对象 | Prometheus、Grafana、Operator、CRD、dashboard loader | 一个 namespace 中由 llm-d guide 部署的实例 |
| 标识 | kube context + monitoring namespace | kube context + workload namespace + guide deployment/release |
| 安装来源 | `install-prometheus-grafana.sh` | guide 的 monitoring component、router monitoring values |
| 主要状态 | stack 是否可用 | monitor CR 是否存在、scrape target 是否 up、角色指标是否可用 |
| mutation | 安装 cluster stack | 为 deployment 启用/修复 monitoring |
| API/DTO 前缀 | `ClusterStack*` | `DeploymentMonitoring*` |

deployment monitoring 可以依赖 cluster stack `ready`，但只能通过公开 service 接口读取其状态，不能直接调用
`cluster_stack.discovery` 或修改 stack operation。未来即使支持外部 Prometheus，deployment monitoring 也可以替换依赖实现而不改变 cluster stack 模块。

## 4. 状态发现与聚合

### 4.1 发现顺序

每次状态查询执行一组有超时的只读命令，默认单条 10 秒、整次查询 20 秒：

1. `kubectl cluster-info`：区分不可达或未授权。
2. 检测 OpenShift `clusterversion`。
3. `helm status llmd -n <namespace> -o json`：确认 release 和 Helm 状态。
4. 按 `app.kubernetes.io/instance=llmd` 一次读取 namespace 中的 Pod、Deployment、StatefulSet、Service。
5. 读取 Prometheus CR、必要 CRD 和 `grafana_dashboard=1` ConfigMap。
6. 将原始资源归一化为组件状态，不向前端返回完整 Kubernetes manifest。

namespace 必须符合 Kubernetes DNS name 规则。MVP 使用服务进程当前 kube context，不接受请求传入 kubeconfig 路径。

### 4.2 组件

| 组件 | 主要证据 | 必需性 |
|---|---|---|
| Prometheus | Prometheus CR、StatefulSet/Pod、Service | 必需 |
| Grafana | Deployment/Pod、Service | 必需 |
| Prometheus Operator | Deployment/Pod，可位于其他 namespace | 必需但允许 external |
| Alertmanager | StatefulSet/Pod | 可选 |
| kube-state-metrics | Deployment/Pod | 可选 |
| node-exporter | DaemonSet/Pod | 可选，可复用 external |
| llm-d dashboards | 带 `grafana_dashboard=1` 且名称匹配 repo `grafana/dashboards/*.json` 的 ConfigMap | desired 来自 repo 目录；配置了 `LLM_D_REPO_ROOT` 时缺失会导致 degraded |
| monitoring CRDs | ServiceMonitor、PodMonitor、PrometheusRule CRD | 必需 |

组件状态：

```text
ready | progressing | degraded | missing | external | unknown
```

对于 workload 组件，`ready`/`desired` 表示该组件所有 Pod 的**容器**就绪数/总数
（例如 alertmanager `2/2`、grafana `3/3`），而非 workload 副本数；无 Pod 时回退为副本数。

Pod 诊断需保留 `phase`、ready container 数、restart count，以及最多 3 条等待/终止 reason。敏感环境变量、Secret、完整 Pod spec 和日志不进入响应。

### 4.3 stack 聚合状态

```text
unknown      尚未完成查询
absent       Helm release 不存在，且没有属于 llmd 的核心资源
installing   当前 namespace 有活跃安装任务，或核心 workload 正在滚动就绪
ready        Helm deployed，Prometheus/Grafana/CRD ready，operator ready 或 external
degraded     release 存在，但一个必需组件 missing/degraded，或 Helm 状态异常
unsupported  OpenShift 等当前安装器不支持的环境
unreachable  Kubernetes API 不可达或凭据无权限
```

若 release 不存在但检测到残留核心资源，状态为 `degraded` 而不是 `absent`，安装操作返回冲突，避免覆盖来源不明的资源。

响应包含 `observed_at` 和 `stale`。前端请求失败后保留最后一次成功快照，但必须显示 stale，不得继续显示为健康。

## 5. 后端 API

Base path：`/api/monitoring/cluster-stack`。时间统一为 UTC ISO 8601。未知字段由 Pydantic 拒绝。

### 5.1 获取状态

```http
GET /api/monitoring/cluster-stack/status?namespace=llm-d-monitoring
```

`200 ClusterStackStatusResponse`：

```json
{
  "cluster": {
    "context": "kind-llm-d",
    "reachable": true,
    "platform": "kubernetes"
  },
  "namespace": "llm-d-monitoring",
  "release": {
    "name": "llmd",
    "status": "deployed",
    "chart": "kube-prometheus-stack-72.6.2",
    "revision": 1
  },
  "status": "ready",
  "message": "Monitoring stack is ready",
  "components": [
    {
      "name": "prometheus",
      "status": "ready",
      "kind": "workload",
      "ready": 2,
      "desired": 2,
      "source": "llmd",
      "diagnostics": []
    },
    {
      "name": "prometheus_operator",
      "status": "external",
      "kind": "workload",
      "ready": 1,
      "desired": 1,
      "source": "cluster",
      "diagnostics": []
    }
  ],
  "active_operation_id": null,
  "observed_at": "2026-08-13T08:10:00Z",
  "stale": false
}
```

### 5.2 安装前检查

```http
POST /api/monitoring/cluster-stack/installations/preflight
Content-Type: application/json
```

```json
{
  "namespace": "llm-d-monitoring",
  "mode": "central",
  "enable_tls": false
}
```

`200 ClusterStackPreflightResponse` 返回：

- `allowed`
- 当前 stack 状态
- `checks`：kubectl、helm、cluster reachability、script、namespace/release 冲突、platform
- `warnings`：例如检测到 external operator/node-exporter
- `command_preview`：脱敏后的固定脚本及参数，仅用于确认

前端必须先成功 preflight 才启用 Install。后端在真正安装前再次执行 preflight，不能信任旧结果。

### 5.3 创建安装任务

```http
POST /api/monitoring/cluster-stack/installations
Content-Type: application/json
Idempotency-Key: <uuid>
```

请求体与 preflight 相同。成功返回 `202 ClusterStackOperationResponse`。

安装参数映射：

| DTO | 脚本参数 |
|---|---|
| `namespace` | `--namespace <namespace>` |
| `mode=individual` | `--individual` |
| `enable_tls=true` | `--enable-tls` |

MVP 页面默认且推荐 `central`。individual mode 需要额外提示：workload namespace 仍需配置 `monitoring-ns` label，此动作不属于本任务。

### 5.4 查询任务

```http
GET /api/monitoring/cluster-stack/operations/{operation_id}
```

返回任务阶段和最近日志：

```json
{
  "operation_id": "01k2...",
  "kind": "install",
  "status": "running",
  "phase": "waiting_for_components",
  "namespace": "llm-d-monitoring",
  "started_at": "2026-08-13T08:10:00Z",
  "finished_at": null,
  "exit_code": null,
  "logs": [
    {
      "sequence": 18,
      "timestamp": "2026-08-13T08:10:08Z",
      "level": "info",
      "message": "Waiting for Prometheus instance"
    }
  ],
  "error": null
}
```

任务状态：

```text
queued -> running -> succeeded
                  -> failed
```

阶段：

```text
preflight | invoking_installer | installing_crds | installing_chart |
loading_dashboards | waiting_for_components | verifying | completed
```

上游输出文本不能可靠地作为状态机唯一依据。`phase` 可根据已识别日志更新，但最终 `verifying` 必须重新调用状态发现；只有 stack 聚合为 `ready` 才把任务标为 `succeeded`。脚本退出 0 但 stack degraded 时任务为 `failed`，错误码为 `INSTALL_VERIFICATION_FAILED`。

### 5.5 DTO 草案

`models.py` 中使用以下核心模型：

```python
MonitoringStackStatus = Literal[
    "unknown", "absent", "installing", "ready", "degraded",
    "unsupported", "unreachable",
]
ComponentStatus = Literal[
    "ready", "progressing", "degraded", "missing",
    "external", "unknown",
]
OperationStatus = Literal["queued", "running", "succeeded", "failed"]
MonitoringMode = Literal["central", "individual"]

class ClusterStackInstallRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    namespace: str = "llm-d-monitoring"
    mode: MonitoringMode = "central"
    enable_tls: bool = False

class ComponentDiagnostic(BaseModel):
    severity: Literal["info", "warning", "error"]
    code: str
    message: str
    resource: str | None = None

class ClusterStackComponent(BaseModel):
    name: str
    status: ComponentStatus
    kind: Literal["workload", "configmap", "crd"] = "workload"
    ready: int | None = None
    desired: int | None = None
    source: Literal["llmd", "cluster", "none"]
    diagnostics: list[ComponentDiagnostic] = Field(default_factory=list)
```

实际实现还应定义 `ClusterSummary`、`HelmReleaseSummary`、`ClusterStackStatusResponse`、
`PreflightCheck`、`ClusterStackPreflightResponse`、`OperationLogEntry` 和
`ClusterStackOperationResponse`，所有 list 使用 `default_factory`。禁止使用无范围的
`MonitoringStatus`、`MonitoringService` 等名称，避免未来与 `DeploymentMonitoringStatus` 混淆。

### 5.6 HTTP 与领域错误

| HTTP | code | 场景 |
|---:|---|---|
| 400 | `PREFLIGHT_FAILED` | 依赖或配置不满足 |
| 401/403 | `UNAUTHORIZED` / `FORBIDDEN` | operator 权限不足 |
| 404 | `OPERATION_NOT_FOUND` | 任务不存在 |
| 409 | `ALREADY_INSTALLED` | stack 已 ready |
| 409 | `INSTALLATION_IN_PROGRESS` | 同 cluster/namespace 已有任务 |
| 409 | `RESIDUAL_RESOURCES_FOUND` | release 缺失但有核心残留资源 |
| 422 | FastAPI validation | namespace 或 DTO 非法 |
| 502 | `CLUSTER_QUERY_FAILED` | kubectl/helm 返回不可解析错误 |
| 503 | `CLUSTER_UNREACHABLE` | 集群不可达 |
| 504 | `COMMAND_TIMEOUT` | 命令或安装超时 |

领域错误统一响应：

```json
{
  "detail": {
    "code": "ALREADY_INSTALLED",
    "message": "Monitoring stack is already installed",
    "retryable": false
  }
}
```

## 6. 安装任务实现

### 6.1 并发和幂等

- 以 `(kube context, namespace)` 加进程内异步锁。
- 同一 key 只允许一个 mutation operation。
- `Idempotency-Key` 在 24 小时内映射到同一个 operation，避免浏览器重试重复安装。
- 安装开始前和获得锁后各检查一次状态。
- 不使用 `shell=True`；参数以数组传给 `asyncio.create_subprocess_exec`。
- 安装总超时默认 15 分钟，可通过服务端环境变量调整，请求不能覆盖。

### 6.2 任务存储

任务元数据和有限日志写入：

```text
MONITORING_OPERATION_ROOT/
  <operation-id>.json
  <operation-id>.log
```

JSON 使用临时文件加原子 rename。单任务最多保留 2,000 行或 2 MiB 脱敏日志，保留期默认 7 天。服务重启后，将遗留的 `queued/running` 标记为 `failed`，
code 为 `SERVICE_RESTARTED`；随后重新发现 cluster 状态，UI 可以看到实际 stack 是否已经 ready。MVP 不盲目恢复安装脚本。

### 6.3 安全与日志

- repo root、operation root 和命令超时只能由服务端环境变量设置。
- namespace 经过严格校验；mode 和布尔选项由枚举映射，禁止透传额外参数。
- 不向脚本传用户控制的环境变量；仅使用后端构造的最小环境。
- ANSI 控制符从日志中移除。
- Secret 内容、token、kubeconfig 内容和 Grafana admin password 不返回前端。
- 不提供任意 `kubectl` API。
- mutation endpoint 必须鉴权、限流并记录 actor、cluster context、namespace、operation ID 和结果；token 本身不得记录。

## 7. 前端设计

### 7.1 导航和文件

在 `LeftNavigation.jsx` 的 **Utility suite** 增加：

```text
Monitoring infrastructure
```

view ID 为 `cluster-monitoring-stack`，使用 `Activity` 或 `Gauge` 图标。在 `App.jsx` 注册
`ClusterMonitoringStackDashboard`。未来 deployment monitoring 使用独立 view
`deployment-monitoring`，不会复用当前页面状态。

```text
src/components/ClusterMonitoringStack/
  ClusterMonitoringStackDashboard.jsx
  ClusterStackSummary.jsx
  ClusterStackComponentTable.jsx
  InstallClusterStackModal.jsx
  ClusterStackOperationProgress.jsx
  clusterMonitoringStackBackend.js
  useClusterMonitoringStackStatus.js

src/components/DeploymentMonitoring/       # 后续
  DeploymentMonitoringDashboard.jsx
  deploymentMonitoringBackend.js
```

页面复用现有 `PageHeader`、`Panel`、`StatCard`、`Badge`、`StatusChip`、`Button`、
`Modal`、`Input`、`Select`、`Checkbox`、`LoadingState` 和 `EmptyState`。

### 7.2 页面布局

1. **Page header**
   - 标题：Cluster Monitoring
   - 当前 kube context、namespace。
   - 最后刷新时间、自动刷新状态和手动 Refresh。

2. **摘要卡**
   - Stack status。
   - Ready components。
   - Helm release/revision。
   - Active operation。

3. **组件状态表**
   - Component、Status、Ready/Desired、Source、Diagnostics。
   - degraded/missing 行可展开查看结构化诊断。
   - 状态始终同时使用文字和图标，不仅依赖颜色。

4. **安装空状态**
   - 仅当状态为 `absent` 时显示 Install monitoring stack。
   - modal 配置 namespace、central/individual、TLS。
   - 展示 preflight checks 和 warnings，确认后创建任务。

5. **任务进度**
   - 显示 phase、持续时间、最近日志。
   - 成功后立即刷新 status。
   - 失败时保留日志和稳定错误码，提供 Retry preflight，不直接重复提交。

6. **degraded 状态**
   - 展示诊断和手动刷新。
   - MVP 不显示“重新安装”按钮，因为上游脚本不会修复已有 release。

### 7.3 近实时刷新

MVP 使用鉴权友好的 polling，而不是 EventSource：

- 页面可见且无安装任务：每 5 秒请求 status。
- 安装任务运行中：每 2 秒请求 operation，每 5 秒请求 status。
- 页面隐藏时暂停；重新可见时立即刷新。
- 同一时刻最多一个 status 请求；新刷新会 abort 旧请求。
- 连续失败使用 5、10、20、30 秒退避。
- 保留最后成功数据并标记 `stale`，显示连接错误。

这样不需要把 GitHub token 放到 URL 中，也无需在第一阶段增加 SSE 连接恢复协议。若未来集群数或客户端数增加，再升级为 SSE/WebSocket。

### 7.4 前端 API 适配器

`clusterMonitoringStackBackend.js` 只暴露：

```js
getClusterStackStatus(namespace, { signal })
preflightClusterStackInstall(request, { signal })
installClusterStack(request, idempotencyKey)
getClusterStackOperation(operationId, { signal })
```

统一解析 FastAPI `detail`，将 `code`、`message`、`retryable` 保留给 UI；不得把非 2xx 响应转换成空状态。

## 8. 关键流程

### 8.1 状态刷新

```mermaid
sequenceDiagram
    participant UI
    participant API
    participant Cluster
    UI->>API: GET /api/monitoring/cluster-stack/status
    API->>Cluster: kubectl/helm read-only queries
    Cluster-->>API: resources and release status
    API-->>UI: normalized snapshot
    UI->>UI: schedule next refresh in 5s
```

### 8.2 缺失后安装

```mermaid
sequenceDiagram
    participant UI
    participant API
    participant Script
    participant Cluster
    UI->>API: POST installations/preflight
    API->>Cluster: dependencies, platform, conflicts
    API-->>UI: allowed + checks + warnings
    UI->>API: POST installations
    API-->>UI: 202 operation
    API->>Script: fixed script + validated args
    Script->>Cluster: CRDs + Helm stack + dashboards
    loop while running
        UI->>API: GET operation
        API-->>UI: phase + logs
    end
    API->>Cluster: verify normalized status
    API-->>UI: succeeded only when stack is ready
```

## 9. 测试与验收

### 9.1 后端单元测试

- kubectl/helm JSON 到组件 DTO 的转换。
- ready、absent、residual、degraded、external operator 聚合。
- namespace 校验和固定参数映射。
- preflight 的 OpenShift、缺少脚本、缺少 helm/kubectl、集群不可达。
- 同 namespace 并发安装和 idempotency key。
- 脚本超时、非零退出、退出 0 但验证失败。
- 日志 ANSI 清理、大小限制和敏感信息过滤。

命令执行通过注入 runner 测试，不要求测试环境连接真实集群。

### 9.2 API 测试

- status、preflight、install、operation 的成功 DTO 和 HTTP 错误映射。
- 未知字段返回 422。
- operation 不存在返回 404。
- active operation 时 status 为 installing 并返回 operation ID。

### 9.3 前端测试

- absent 显示安装入口；ready/degraded 不显示。
- preflight 未通过时无法确认安装。
- polling、visibility pause、abort 和退避。
- operation 成功后刷新 status。
- stale 快照、错误码和组件诊断可见。
- 状态文字、键盘操作、modal focus 和窄屏布局。

### 9.4 MVP 验收场景

1. 空集群打开页面，5 秒内显示 `absent`。
2. 点击安装、preflight 成功、确认后收到 `202`，页面持续显示阶段和日志。
3. 安装完成后，页面无需刷新浏览器即变为 `ready`。
4. 删除或破坏 Grafana Pod 后，页面在 10 秒内显示 `installing` 或 `degraded`；恢复后回到 `ready`。
5. 集群不可达时显示 `unreachable`，不能安装，且旧健康快照被标为 stale。
6. 集群已有 external operator/node-exporter 时不误报核心 stack 故障。
7. 两个浏览器同时安装同一 namespace，最多只有一个任务执行脚本。

## 10. 后续阶段

- 管理 workload namespace 的 PodMonitor、ServiceMonitor 和 router monitoring values。
- 查询 Prometheus `/api/v1/targets`，展示 llm-d scrape target health。
- 受控的 Grafana/Prometheus 访问入口。
- degraded stack 的显式 repair/upgrade 流程。
- 多 cluster registry 和 server-managed kubeconfig。
- SSE 推送、告警历史和审计页面。
