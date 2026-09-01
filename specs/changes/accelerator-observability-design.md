# 提案：Accelerator Observability Services（加速器可观测性服务）

- **状态：** 草案 — Gate A 评审决策已确认（见 §10），待实现。
- **变更目录：** `specs/changes/accelerator-observability-design.md`
- **参考架构：** `llm_d_bench/monitoring/cluster_stack/`（后端）、
  `src/components/ClusterMonitoringStack/`（前端）。
- **上游文档：**
  - XPUM Daemon Helm chart：https://github.com/intel/xpumanager/blob/main/xpumd/charts/xpumd/README.md
  - XPUM 监控指南：https://github.com/intel/xpumanager/blob/main/xpumd/docs/MONITORING.md

---

## 1. 背景与目标

当前集群监控栈只管理一件事：Prometheus/Grafana 的 "Cluster infrastructure"
（集群基础设施）栈（见 `ClusterMonitoringStackDashboard.jsx` 的
"Observability services" 区域）。该面板中有一个保留、禁用的
"Deployment monitoring" 卡片，且完全没有 **加速器级别** 可观测性的概念。

本次变更把加速器可观测性作为现有集群监控栈的 **同级能力** 引入，归属同一个
monitoring 域，并复用同一 `/api/v1/monitoring/*` 代理路径。第一个具体后端是
**Intel GPU**，通过 Intel XPUM Daemon（xpumd）Helm chart 进行监控。

用户侧需求：

- 在监控面板 "Live infrastructure state"（实时基础设施状态）区块的 **下方** 增加
  **"Accelerator Observability services"（加速器可观测性服务）** 面板。
- 以 **Tab（页签）** 区分不同硬件，当前只保留 **Intel GPU** 一个 Tab。
- 在 Intel GPU 内支持 **两种访问模式**：`dra`（K8s DRA GPU driver）和
  `plugin`（K8s GPU device plugin）。这是 chart 支持的 `gpuAccess` 取值中我们
  仅需实现的两个；`i915` / `xe` / `none` 不在范围内。
- API 与后端架构必须对齐既有 monitoring 架构（router → service →
  discovery/operations、Pydantic DTO、领域错误、`CommandRunner` 异步执行）。

### 非目标（Non-goals）

- v1 不实现 NVIDIA/AMD 等其他加速器 provider（registry 即扩展点）。
- 不做 per-deployment llm-d 实例监控（仍属于保留的 "Deployment monitoring" Tab / Planned 占位）。
- 不从浏览器接收 kubeconfig；发现逻辑与 `cluster_stack` 一样，全部在服务端基于
  当前 kube context 执行。

---

## 2. 加速器抽象（扩展点）

为了让面板真正支持多硬件，后端用 `AcceleratorType` 字面量建立一个小型
**provider registry**。每个 provider 实现与 `cluster_stack` service 相同的接口，
因此新增硬件只需注册一个 provider，而不是复制路由。

```
AcceleratorType = Literal["intel_gpu"]            # v1；未来: "nvidia_gpu", "amd_gpu", ...
GpuAccess       = Literal["dra", "plugin"]        # v1；chart 还允许 "i915"/"xe"/"none"
```

一个 provider 暴露四个异步能力：

| 能力 | 概念签名 | Intel GPU 实现 |
|---|---|---|
| `discover_status(namespace, runner)` | `AcceleratorStatusResponse` | 查询 xpumd DaemonSet + Pod + 可选的 ServiceMonitor/Grafana dashboard |
| `preflight(request)` | `AcceleratorPreflightResponse` | 检查 kubectl/helm、DRA admin-access 标签、chart 可用性、栈状态 |
| `install(request, idempotency_key)` | `AcceleratorOperationResponse` | 以受跟踪的异步操作执行 `helm upgrade --install xpumd … --set gpuAccess=<dra\|plugin>`（幂等：缺失时安装、`degraded` 时补齐） |
| `get_operation(operation_id)` | `AcceleratorOperationResponse` | 读取持久化的操作状态 |

`intel_gpu` provider 的发现/安装逻辑是本方案详细说明的重点。registry 刻意保持
轻量：一个字典 `{ "intel_gpu": IntelGpuProvider() }`，外加一个 capabilities 接口
供前端渲染 Tab。

---

## 3. 后端架构

新增包 `llm_d_bench/monitoring/accelerator/`，与
`llm_d_bench/monitoring/cluster_stack/` 一一对应：

```
llm_d_bench/monitoring/accelerator/
├── __init__.py        # 导出 router
├── errors.py          # AcceleratorError（形状同 ClusterStackError）
├── models.py          # Pydantic DTO（StrictModel，extra="forbid"）
├── registry.py        # provider registry + AcceleratorProvider 协议
├── intel_gpu.py       # Intel GPU（xpumd）provider：discovery + preflight + install argv
├── operations.py      # AcceleratorOperationManager（持久化异步 helm upgrade --install）
├── router.py          # FastAPI 路由，前缀 /api/v1/monitoring/accelerators
└── service.py         # 编排：解析 provider、校验、分发
```

### 3.1 复用而非重复

- 直接复用 `llm_d_bench/monitoring/kubernetes.CommandRunner` 执行所有
  `kubectl` / `helm` 子进程调用。
- `operations.py` 泛化 `ClusterStackOperationManager`——相同的
  `OperationStore`（`MONITORING_OPERATION_ROOT` 下的 JSON 文件）、相同的幂等键
  语义、相同的日志脱敏与 `_MAX_LOG_LINES`/字节上限。如需，可继承/复用
  cluster_stack 的 manager 并替换 verifier；对外接口保持一致。
- 错误模型一致：`AcceleratorError(code, message, retryable, status_code)`，
  提供 `.detail() -> {"code", "message", "retryable"}`。

### 3.2 路由注册

在 `llm_d_bench/api/main.py` 中新增：

```python
from llm_d_bench.monitoring.accelerator import router as accelerator_router
...
app.include_router(accelerator_router)
```

现有 `server/monitoring.ts` 代理已把整个 `/api/v1/monitoring/*` 转发到上游 Python
API，因此 **无需改动代理**。新路由自动继承现有 `requireMonitoringOperator`
鉴权（GitHub token → `user`/`admin` 权限）。

---

## 4. 数据模型（Pydantic DTO）

所有模型与 `cluster_stack.models` 一致，使用 `StrictModel`（`extra="forbid"`）。

```python
AcceleratorType    = Literal["intel_gpu"]
GpuAccess          = Literal["dra", "plugin"]
AcceleratorStatus  = Literal["unknown", "absent", "installing", "ready", "degraded", "unsupported", "unreachable"]
ComponentStatus    = Literal["ready", "progressing", "degraded", "missing", "external", "unknown"]
OperationStatus    = Literal["queued", "running", "succeeded", "failed"]
```

### 4.1 `AcceleratorCapability`（Tab 元数据）

```python
class AcceleratorCapability(StrictModel):
    type: AcceleratorType                 # "intel_gpu"
    display_name: str                     # "Intel GPU"
    access_modes: list[GpuAccess]         # ["dra", "plugin"]
    release_name: str                     # "xpumd"
    default_namespace: str                # "intel-xpumd"

class AcceleratorCapabilitiesResponse(StrictModel):
    accelerators: list[AcceleratorCapability]
```

这是前端渲染 Tab、以及获知可提供哪些访问模式的数据源。`accelerators` 的顺序即
Tab 顺序。

### 4.2 `AcceleratorInstallRequest`

```python
class AcceleratorInstallRequest(StrictModel):
    accelerator: AcceleratorType          # "intel_gpu"
    access_mode: GpuAccess = "dra"
    namespace: str = "intel-xpumd"

    @field_validator("namespace")
    def validate_namespace(cls, v: str) -> str:
        return validate_namespace(v)      # 复用 K8s DNS label 校验
```

Prometheus / Grafana **始终启用**（决策 4）：xpumd 不独立部署监控栈，而是复用现有
Cluster infrastructure 的 Prometheus 与 Grafana——`prometheus.release` 取集群栈
release（`llmd`），`grafana.namespace` 取集群栈 namespace（`llm-d-monitoring`），
安装命令见 §6.2。因此请求体不再暴露 `enable_prometheus` / `enable_grafana` 开关。

### 4.3 `AcceleratorStatusResponse`

```python
class AcceleratorComponent(StrictModel):
    name: str                              # "xpumd", "prometheus_service_monitor", "grafana_dashboard", "gpu_nodes"
    status: ComponentStatus
    kind: Literal["workload", "configmap", "crd", "node"] = "workload"
    ready: int | None = None
    desired: int | None = None
    diagnostics: list[ComponentDiagnostic] = Field(default_factory=list)

class AccessModeAvailability(StrictModel):
    mode: GpuAccess                          # "dra" | "plugin"
    available: bool                          # 环境是否具备对应 K8s 资源
    detected: bool                           # 是否实际检测到（区别于未知/未检测）
    message: str | None = None               # 不可用时的原因

class AcceleratorStatusResponse(StrictModel):
    accelerator: AcceleratorType
    access_mode: GpuAccess | None = None     # 当前生效/最近安装的模式；absent/unknown 时为 None
    access_modes: list[AccessModeAvailability] = Field(default_factory=list)
    cluster_reachable: bool
    context: str | None = None
    namespace: str
    release: HelmReleaseSummary            # 复用 cluster_stack.models.HelmReleaseSummary
    status: AcceleratorStatus
    message: str
    components: list[AcceleratorComponent] = Field(default_factory=list)
    active_operation_id: str | None = None
    observed_at: datetime
    stale: bool = False
```

Intel GPU 组件语义（见 §6.1）：

| 组件 | 状态推导 |
|---|---|
| `xpumd` | DaemonSet `desiredNumberScheduled` vs `numberReady` |
| `prometheus_service_monitor` | xpumd 生成的 ServiceMonitor，由现有 Cluster infra 的 Prometheus 抓取；`missing` 表示尚未生成 |
| `grafana_dashboard` | xpumd 生成的 Grafana dashboard ConfigMap，由现有 Cluster infra 的 Grafana 加载；`missing` 表示尚未生成 |
| `gpu_nodes` | 带 `intel.feature.node.kubernetes.io/gpu=true` 标签的节点；≥1 时为 `ready` |

### 4.4 Preflight / 操作模型

`AcceleratorPreflightCheck`、`AcceleratorPreflightResponse`、`OperationLogEntry`、
`OperationError`、`AcceleratorOperationResponse` 是 cluster_stack 对应模型
（`PreflightCheck`、`ClusterStackPreflightResponse`、`OperationLogEntry`、
`OperationError`、`ClusterStackOperationResponse`）的结构化复制，其中
`kind: Literal["install"]`，并在操作响应上新增 `access_mode`。

### 4.5 Observability 链接模型

- `ObservabilityLink` — `{ kind: Literal["prometheus" | "grafana"], label, available, service, namespace, port, local_port, message }`，
  表示一个可跳转的观测页面入口。`port` 为远程服务端口（9090/80），`local_port` 为
  本机端口转发的监听端口（见 §6.3）。
- `AcceleratorLinksResponse` — `{ accelerator, links: list[ObservabilityLink] }`。

---

## 5. API 设计

前缀：`/api/v1/monitoring/accelerators`。鉴权继承自 `server/monitoring.ts`
（`requireMonitoringOperator`）。所有路由返回上述 DTO，并通过共享的
`_http_error` 将 `AcceleratorError` 转为 `HTTPException`。

| 方法 | 路径 | 请求 | 响应 | 用途 |
|---|---|---|---|---|
| GET | `/api/v1/monitoring/accelerators` | — | `AcceleratorCapabilitiesResponse` | 列出支持的加速器（Tab） |
| GET | `/api/v1/monitoring/accelerators/{accelerator}/status?namespace=&access_mode=` | query | `AcceleratorStatusResponse` | 当前 xpumd 部署/健康状态 |
| POST | `/api/v1/monitoring/accelerators/{accelerator}/installations/preflight` | `AcceleratorInstallRequest` | `AcceleratorPreflightResponse` | 预检 + 命令预览 |
| POST | `/api/v1/monitoring/accelerators/{accelerator}/installations` | `AcceleratorInstallRequest` + `Idempotency-Key` 头 | `AcceleratorOperationResponse`（202） | 启动受跟踪的 helm upgrade --install（安装或修复） |
| GET | `/api/v1/monitoring/accelerators/{accelerator}/operations/{operation_id}` | — | `AcceleratorOperationResponse` | 轮询安装进度 |
| GET | `/api/v1/monitoring/accelerators/{accelerator}/links` | — | `AcceleratorLinksResponse` | 返回 Prometheus / Grafana 的可跳转链接（端口转发隧道） |

`{accelerator}` 必须是已注册的 `AcceleratorType`，否则
`404 { "code": "ACCELERATOR_NOT_SUPPORTED", ... }`。

### 5.1 状态语义（Intel GPU）

- `unreachable` — `kubectl cluster-info` 失败（同 cluster_stack）。
- `absent` — 无 `xpumd` Helm release，且无 xpumd DaemonSet。
- `installing` — `(context, namespace)` 存在活跃安装操作。
- `ready` — release `deployed`、`xpumd` 组件 `ready`，且已启用的
  Prometheus/Grafana 组件 `ready`（未启用则视为满足）。
- `degraded` — xpumd 存在但未完全 ready，或启用了可选组件却缺失/降级。
- `unsupported` — 保留给无法运行 xpumd 的平台；v1 中除集群不可达外暂不使用。

### 5.2 Preflight 检查（Intel GPU）

1. `kubectl` 可用。
2. `helm` 可用（并尽量探测能否访问 `oci://ghcr.io/intel` 仓库）。
3. `cluster` 可达。
4. `access_mode_pods` — 校验所选 `access_mode` 对应的 K8s 资源已存在（决策 2）：
   - `dra`：检测 DaemonSet `intel-gpu-resource-driver-kubelet-plugin`
     （namespace `intel-gpu-resource-driver`）ready；否则 `failed`，提示先部署 DRA driver。
   - `plugin`：检测 DaemonSet `intel-gpu-plugin`（label `app=intel-gpu-plugin`）ready，
     且其 pod spec 的容器参数中包含 `-enable-monitoring`；否则 `failed`，提示先部署
     GPU device plugin 并补上该 flag。Intel GPU plugin 仅在带 `-enable-monitoring`
     启动时才会注册 `gpu.intel.com/monitoring` 扩展资源，缺失会导致 xpumd 一直
     `Pending`（`Insufficient gpu.intel.com/monitoring`）。
5. `access_label` — 当 `access_mode == "dra"` 时，要求命名空间标签
   `resource.kubernetes.io/admin-access=true`（chart README 要求 DRA 监控必须打此标签）。
6. `gpu_nodes` — 至少一个节点带 `intel.feature.node.kubernetes.io/gpu=true` 标签
   （或已启用 NFD）。缺失时仅告警；否则 xpumd 会一直 `Pending`。
7. `monitoring_stack` — 复用 `cluster_stack.get_status()` 校验 Cluster infrastructure
   为 `ready`（决策 4）。未 ready 时 `failed`：xpumd 的 ServiceMonitor / dashboard 必须
   由现有 Prometheus / Grafana 抓取，不独立部署监控栈。
8. `stack_state` — 在 `absent` 或 `degraded` 时允许安装/修复；`ready` 时返回
   `ALREADY_INSTALLED`（409）。安装统一走 `helm upgrade --install`，因此
   `degraded`（如缺失 ServiceMonitor / dashboard）可被重新对账补齐。

`command_preview` 即将要执行的 `helm upgrade --install` argv（见 §6.2），供评审。

---

## 6. Intel GPU provider 细节（xpumd）

### 6.1 发现（Discovery）

发现通过 `CommandRunner` 执行以下命令并聚合为 `AcceleratorStatusResponse`
（支持的均加 `-o json`）：

```text
kubectl config current-context
kubectl cluster-info
helm status xpumd -n <namespace> -o json
helm list -n <namespace> --filter ^xpumd$ -o json
kubectl get daemonsets,services -n <namespace> -l app.kubernetes.io/name=xpumd -o json
kubectl get servicemonitors -n <namespace> -o json                 # 启用 prometheus 时
kubectl get configmaps -n <namespace> -l grafana_dashboard=1 -o json  # 启用 grafana 时
kubectl get nodes -l intel.feature.node.kubernetes.io/gpu=true -o json
kubectl get daemonsets --all-namespaces -l app=intel-gpu-plugin -o json
kubectl get daemonsets --all-namespaces -l app.kubernetes.io/name=intel-gpu-resource-driver -o json
```

访问模式自动检测（决策 2）——根据环境实际情况产出
`access_modes: list[AccessModeAvailability]`，前端据此启用/禁用/告警：

| 模式 | 可用条件 | 检测方式 |
|---|---|---|
| `dra` | DaemonSet `intel-gpu-resource-driver-kubelet-plugin`（ns `intel-gpu-resource-driver`）ready | `kubectl get daemonsets --all-namespaces` 匹配名称/label |
| `plugin` | DaemonSet `intel-gpu-plugin`（label `app=intel-gpu-plugin`）ready，且容器参数含 `-enable-monitoring` | 同上 |

`access_mode`（当前生效/最近安装模式）在可检测时从 xpumd DaemonSet 的 pod spec /
chart values 推断（chart 会注入 DRA claim 或 device-plugin 资源）；否则保持 `None`。

`prometheus_service_monitor` 与 `grafana_dashboard` 组件由 xpumd 生成，但由现有
Cluster infrastructure 的 Prometheus / Grafana 消费（决策 4）；发现时用集群栈
namespace/release 定位，而非新建。

### 6.2 安装命令

chart 版本固定为 `2.1.0`（决策 3）。Prometheus / Grafana 始终启用，且引用
现有 Cluster infrastructure 的 release / namespace（决策 4），不独立部署监控栈：

```text
helm upgrade --install xpumd oci://ghcr.io/intel/xpumanager/charts/xpumd \
  --version 2.1.0 \
  --set gpuAccess=<dra|plugin> \
  --set-string 'nodeSelector.intel\.feature\.node\.kubernetes\.io/gpu=true' \
  --set prometheus.monitor=true \
  --set prometheus.release=<cluster-stack release: llmd> \
  --set grafana.dashboards=true \
  --set grafana.namespace=<cluster-stack namespace: llm-d-monitoring> \
  --set config.service.pipelines.metrics.exporters={intel_xpu_info,prometheus} \
  --namespace <namespace>
```

`config.service.pipelines.metrics.exporters={intel_xpu_info,prometheus}` 是**必须**的：
chart 默认 metrics pipeline 只导出到 `intel_xpu_info`（本地 gRPC socket，供 `xpumd` CLI
使用），Prometheus exporter（`0.0.0.0:8080`）虽已定义但未接入 pipeline，端口不会监听，
ServiceMonitor 会抓取失败（`connection refused`，target `down`）。接入后 8080 才暴露
`/metrics`，Prometheus 才能抓到 `hw_*` 指标。

使用 `helm upgrade --install`（而非 `helm install`）保证幂等：release 不存在时安装，
已存在但 `degraded`（如缺失 ServiceMonitor / Grafana dashboard）时升级补齐，
`ready` 时由 preflight 的 `stack_state` 拦截（409 `ALREADY_INSTALLED`）。

其中 `<cluster-stack release>` / `<cluster-stack namespace>` 从
`cluster_stack.get_status()` 检测得到（默认 `llmd` / `llm-d-monitoring`），与
`install-prometheus-grafana.sh` 的部署一致；二者可由配置覆盖，但默认跟随集群栈。

当 `access_mode == "dra"` 时，service 层先确保命名空间已打标签（必要时创建命名空间
并应用 `resource.kubernetes.io/admin-access=true`）。安装以受跟踪的异步操作执行
（子进程、流式日志、阶段流转：`preflight` → `installing_chart` → `waiting_for_pods`
→ `verifying` → `completed`），机制与 `ClusterStackOperationManager._run` 完全一致。

### 6.3 Prometheus / Grafana 链接（端口转发）

Cluster infrastructure 的 Prometheus 与 Grafana 服务均为 ClusterIP，浏览器无法直接
访问；因此前端 "Dashboards" 区的链接按钮通过后端建立的 `kubectl port-forward` 隧道
跳转，而非配置 NodePort / Ingress。

- 后端新增共享模块 `llm_d_bench/monitoring/port_forward.py`，以
  `(namespace, service, remote_port)` 为键缓存隧道，端口从 `18000–18999` 分配，
  带 3 次重试；应用 shutdown 时统一清理。隧道用 `--address 0.0.0.0` 绑定到所有
  网卡，使外网机器也能访问（而非仅 `127.0.0.1`）。仅对 xpumd 所需的少数服务开启
  临时隧道，与既有 `cluster/router.py` 的同步 `port-forward` 实现相互独立。
- `GET /{accelerator}/links` 在集群栈 namespace 内做服务发现：Prometheus 匹配
  `name.endswith("-prometheus")`（正确命中 `llmd-kube-prometheus-stack-prometheus`，
  避开 node-exporter），远程端口 `9090`；Grafana 匹配 `name.endswith("-grafana")`，
  远程端口 `80`。命中后调用 `port_forward.ensure()` 返回本机监听端口，填充到
  `local_port`。
- 前端在 `cluster_reachable` 时展示 Prometheus / Grafana 两个按钮（位于 "GPU access
  mode" 上方），点击后用 `window.location.hostname` + `local_port` 拼出
  `http://<host>:<local_port>` 并 `window.open()` 新开标签页。复用浏览器当前访问的
  host，保证无论本机或外网机器访问 UI，链接都指向 API 主机上已对外绑定的隧道端口。
  隧道建立失败时返回 `linksError` 并提示重试。

---

## 7. 前端设计

### 7.1 位置与层级

变更落在 `ClusterMonitoringStackDashboard.jsx`，把原 "Observability services"
的三张并列卡片改造为 **服务级 Tab 栏**，每个 Tab 驱动自己的详情面板：

1. **服务级 Tab 栏**（`role="tablist"`，复用 `ToggleGroup`，`fullWidth`）位于
   "Observability services" 分区标题下方，包含三个 Tab：
   - **Cluster infrastructure** — 默认激活。
   - **Accelerator Observability services** — 激活后渲染加速器面板。
   - **Deployment monitoring** — 保留 / Planned 占位。
2. **每个 Tab 一个独立详情面板**，同一时刻只渲染激活 Tab 的面板，内容不再
   混排在下方：
   - `cluster` → 现有 cluster stack 内容（`status.error` / `installSuccess` /
     `unhealthyStack` 横幅 + `ClusterStackSummary` + operation progress +
     `ClusterStackComponentTable` + absent / degraded 空状态）。
   - `accelerator` → `<AcceleratorObservabilityPanel />`。
   - `deployment` → Planned 占位 `EmptyState`（`Boxes` 图标）。
3. Dashboard 新增 `activeServiceTab` state（默认 `cluster`），Tab 切换即切换
   下方条件渲染的面板；服务级 Tab 栏本身始终可见。

新增组件文件（与现有 monitoring 组件同级）：

```
src/components/ClusterMonitoringStack/
├── acceleratorObservabilityBackend.js   # fetch 封装（镜像 clusterMonitoringStackBackend.js）
├── useAcceleratorObservability.js       # 轮询 hook（镜像 useClusterMonitoringStackStatus.js）
├── AcceleratorObservabilityPanel.jsx    # 硬件 Tab + 各 Tab 状态卡片 + 安装弹窗接线
└── InstallAcceleratorModal.jsx          # dra/plugin 选择器（按环境检测可用性）、preflight 预览
```

### 7.2 面板结构

```text
<ClusterMonitoringStackDashboard>
└─ <section> Observability services
   ├─ 服务级 Tab 栏 (role="tablist", ToggleGroup fullWidth)
   │    [ Cluster infrastructure ● ] [ Accelerator Observability services ] [ Deployment monitoring ·Planned ]
   │
   └─ 激活 Tab 的详情面板（同一时刻只渲染一个）
        ├─ cluster：现有 cluster stack 内容
        │     status.error / installSuccess / unhealthyStack 横幅
        │     + ClusterStackSummary + operation progress + ClusterStackComponentTable
        │     + absent / degraded 空状态
        │
        ├─ accelerator：<AcceleratorObservabilityPanel />
        │     ┌─────────────────────────────────────────────────────────┐
        │     │ [GPU] Intel GPU                        [Active Badge]   │
        │     │  通过 xpumd DaemonSet 采集 Intel GPU 遥测                │
        │     │                                                         │
        │     │ 访问模式（按环境自动检测可用性）                            │
        │     │  (●) dra   ✓ DRA driver pods 已就绪                     │
        │     │  ( ) plugin ⚠ 未检测到 intel-gpu-plugin → 禁用+提示       │
        │     │                                                         │
        │     │ 组件 Components                                         │
        │     │  xpumd                     ● Ready   2/2                │
        │     │  prometheus_service_monitor ● Ready 依赖 Cluster infra   │
        │     │  grafana_dashboard         ● Ready 依赖 Cluster infra   │
        │     │  gpu_nodes                 ● Ready   3                  │
        │     │                                                         │
        │     │ [Install xpumd / Repair xpumd] [Refresh]                │
        │     └─────────────────────────────────────────────────────────┘
        │
        └─ deployment：Planned 占位 EmptyState（Boxes 图标）
```

- **服务级 Tab 栏** — "Observability services" 分区标题下方，复用
  `ToggleGroup`（`fullWidth`，`role="tablist"`）渲染三个服务 Tab，绑定
  dashboard 的 `activeServiceTab` state；切换仅替换下方面板，不做卡片跳转。
- **硬件 Tab（accelerator 面板内部）** — 每个来自
  `GET /api/v1/monitoring/accelerators` 的 `AcceleratorCapability` 对应一个 Tab。
  v1 只渲染一个 Tab，**Intel GPU**（使用 `Gauge` 图标）。Tab 为简单的
  `role="tablist"` 按钮组；激活的 Tab 驱动状态查询。
- **激活 Tab 内容** — 复用现有卡片语法的状态卡片：
  - 标题 "Intel GPU" + 状态 `Badge`（`Active`/`Installing`/`Degraded`/`Not installed`）。
  - 组件明细（复用 `ClusterStackComponentTable` 风格）：xpumd、service monitor、
    dashboard、GPU nodes。
  - **访问模式选择器** — 由 `access_modes`（§4.3）驱动：只启用环境实际具备的
    模式，不可用项置灰并提示原因；两个都不可用时禁用安装 CTA 并提示先部署
    DRA driver 或 GPU plugin（决策 2）。
  - **安装 CTA** — 类似 `InstallClusterStackModal`，提交前展示 preflight 预览；
    Prometheus/Grafana 开关不再提供（恒为启用，依赖现有 Cluster infra，决策 4）。
    `absent` 时按钮为 "Install xpumd"；`degraded`（stack 不全）时按钮为
    "Repair xpumd"（空状态下为 "Repair / reinstall"），走同一 preflight + 安装弹窗，
    后端以 `helm upgrade --install` 对账补齐缺失资源。
  - 错误横幅 + "Retry"，镜像现有 `status.error` 提示。
- **轮询** — 复用 `useClusterMonitoringStackStatus.js` 的重试/退避 +
  visibility-change 模式；`dra`/`plugin` 选择是本地 UI 状态，仅在安装时作为
  `access_mode` query/body 传入。

### 7.3 前端 JS

`acceleratorObservabilityBackend.js` 镜像 `clusterMonitoringStackBackend.js`
（相同的 `requestJson`、`errorDetails`、`X-Prism-Github-Token` 头处理）：

```js
const BASE_PATH = '/api/v1/monitoring/accelerators';
getAcceleratorCapabilities({ signal })
getAcceleratorStatus(accelerator, { namespace, accessMode, signal })
preflightAcceleratorInstall(request, { signal })
installAccelerator(request, idempotencyKey)
getAcceleratorOperation(accelerator, operationId, { signal })
```

### 7.4 本地联调端口

- FastAPI / uvicorn（simulation + monitoring 共享）：**8182**
  （`package.json` 的 `simulation` 脚本；`server/simulation-proxy.ts` 与
  `server/monitoring.ts` 的默认上游同为 `http://127.0.0.1:8182`）。
- Express 后端（`server/server.js`，`PORT` 默认）：**3010**。
- Vite 前端（`vite.config.js` `server.port` / `--port`）：**5174**，
  `/api` 代理目标默认 `http://localhost:3010`。

---

## 8. 数据流

```mermaid
sequenceDiagram
    participant UI as AcceleratorObservabilityPanel
    participant Proxy as server/monitoring.ts
    participant API as FastAPI (accelerator router)
    participant K8s as kubectl / helm (CommandRunner)

    UI->>Proxy: GET /api/v1/monitoring/accelerators
    Proxy->>API: forward (X-Prism-Github-Token)
    API-->>UI: AcceleratorCapabilitiesResponse (tabs)

    UI->>Proxy: GET /api/v1/monitoring/accelerators/intel_gpu/status
    Proxy->>API: forward
    API->>K8s: kubectl/helm discovery (async)
    K8s-->>API: JSON
    API-->>UI: AcceleratorStatusResponse

    UI->>Proxy: POST /api/v1/monitoring/accelerators/intel_gpu/installations
    Proxy->>API: forward
    API->>K8s: helm upgrade --install xpumd --set gpuAccess=...
    API-->>UI: 202 AcceleratorOperationResponse
    UI->>API: poll GET .../operations/{id} (via proxy)
```

---

## 9. 成功标准

- `GET /api/v1/monitoring/accelerators` 返回 `intel_gpu`，且 `access_modes: ["dra", "plugin"]`。
- status/preflight/install/operation 接口行为与 `cluster-stack` 对应接口一致
  （错误码、202 + 幂等、操作恢复）。
- "Accelerator Observability services" 面板渲染在 "Live infrastructure state" 下方，
  展示 Intel GPU Tab，并端到端支持 `dra` 与 `plugin` 安装流程；`degraded`
  （stack 不全）时可 "Repair / reinstall" 对账补齐。
- 无需改动 `server/monitoring.ts`；鉴权自动继承。
- 新包有对应 `pytest` 测试（镜像 `cluster_stack` 的 `test_*` 文件），
  `npm run lint` 与 `npm run build` 通过。

## 10. 已确认决策（Gate A）

1. **Registry（采用）：** 在 `{accelerator}` 路径参数背后使用轻量 provider
   registry（`registry.py`），未来硬件新增 provider 即可，不复制路由。
2. **访问模式自动检测：** 两种 `access_mode`（`dra` / `plugin`）都要求集群里已有
   对应的 K8s 资源。后端自动监控环境，并在 status（`access_modes`）与 preflight
   （`access_mode_pods`）中反映实际可用性；前端据此只启用可用选项，对不可用选项
   给出警告提示。
3. **chart 版本：** 固定 `--version 2.1.0`。
4. **Prometheus/Grafana 依赖：** xpumd 恒启用 Prometheus + Grafana，但只依赖现有
   Cluster infrastructure 部署的 Prometheus / Grafana（`prometheus.release` 取集群栈
   release `llmd`，`grafana.namespace` 取集群栈 namespace `llm-d-monitoring`），
   不独立部署监控栈；preflight 增加 `monitoring_stack` 校验，集群栈非 `ready` 时阻止安装。
