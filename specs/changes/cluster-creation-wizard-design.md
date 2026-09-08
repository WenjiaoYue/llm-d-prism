# 提案：Cluster Creation Wizard（新建集群向导）

- **状态：** 草案 — 待评审。
- **变更目录：** `specs/changes/cluster-creation-wizard-design.md`
- **参考架构：**
  - 前端：`src/components/OptimizationClusterOverview.jsx`（现有 "Add an existing
    k8s cluster" 单步弹窗）、`src/components/DataConnections/SubmitValidationPage.jsx`
    （现有多步向导 UI 模式可复用）。
  - 后端：`llm_d_bench/cluster/`（registry/service/router）、
    `llm_d_bench/storage/`（Storage 卷）、`llm_d_bench/model_cache/`（Model Cache
    下载 Job 编排）、`llm_d_bench/monitoring/cluster_stack/repo.py`（llm-d 仓库缓存）、
    `llm_d_bench/evaluate/router.py`（llm-d-benchmark 仓库缓存，`_managed_benchmark_root`）。

---

## 1. 背景与目标

当前"新建集群"是 `OptimizationClusterOverview.jsx` 里的一个单步弹窗：用户填写
名称、描述，上传 kubeconfig 文件，提交后 `POST /api/cluster/clusters`
同步校验并落盘（`llm_d_bench/cluster/registry.py::create_cluster`）。集群创建之后，
用户仍需分别、手动地：

1. 去 Storage 页面新建一个 Storage 卷（作为 Model Cache 的落盘位置）。
2. 去 Model Cache 页面挑选模型、配置 HF Token 来源（当前仅支持
   `HOST`——读后端进程所在主机的 `~/.cache/huggingface/token`——或
   `EXISTING_SECRET`——引用集群里已存在的 Secret；**没有**"直接粘贴 Token、
   由 Prism 在集群里新建 Secret"这种模式）、发起下载。
3. 去 Deploy/Evaluate 页面各自处理 llm-d 与 llm-d-benchmark 的版本/commit：
   - Evaluate 侧已经有版本化仓库缓存（`_BENCHMARK_REPOSITORY`/`_BENCHMARK_REVISION`
     环境变量 + `_managed_benchmark_root()`，缓存于
     `~/.cache/llm-d-bench/backends/<repo+revision 的 hash>`，clone→checkout→建
     venv→pip install，带文件锁防止并发重复安装）。
   - Monitoring 侧的 llm-d 仓库缓存（`monitoring/cluster_stack/repo.py`）**没有
     版本参数**：永远 clone `main` 分支到固定目录 `~/.llm-d-bench/llm-d`，无法
     按 commit/tag 区分，多个集群若需要不同版本会互相覆盖。

本提案把"新建集群"从一个单步表单升级为一个 **多步向导（Wizard）**，让运维/benchmark
工程师在拿到一个新 k8s 集群时，一次性完成：kubeconfig 接入 → 网络代理 → 软件版本
锁定 → （可选）Model Cache 预热，减少后续手动串联多个页面的操作。

### 目标

- 新建集群向导包含（按步骤）：
  1. **基本信息**（沿用现状）：名称、描述、kubeconfig 文件。
  2. **网络代理**：`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，可勾选"沿用默认代理"或
     "为此集群自定义"。
  3. **软件版本**：llm-d、llm-d-benchmark 的版本号或 commit SHA，创建时后台预热
     对应的仓库/安装缓存。
  4. **Model Cache（可选）**：用户提供 `HF_TOKEN`，Prism 在目标集群里新建
     Secret；选择/新建一个 Storage 卷；选择要预热的模型（HuggingFace repo id +
     revision）；创建完成后自动触发下载。
  5. **确认**：只读汇总，提交。
- 之后 Evaluate、Monitoring 等模块在同一集群下**默认**使用该集群锁定的 llm-d /
  llm-d-benchmark 版本，而不需要用户每次都通过环境变量或请求体覆盖。
- 步骤 2-4 全部可选/可跳过：跳过等价于现状（无代理覆盖、使用全局默认版本、不
  预热模型），保证不破坏现有的"只传 kubeconfig"最小流程与既有自动化脚本
  （`POST /api/cluster/clusters` 的现有必填字段不变，新增字段全部可选）。

### 非目标

- 不做"自动发现集群自身代理配置"（例如探测 kube-system 里的
  proxy ConfigMap/节点 `/etc/environment`）。"沿用集群自身代理"在本提案中的准确
  含义见 §4.2（有意简化，标注为待确认的假设）。
- 不引入新的 Model Catalog 数据源；Model Cache 步骤仅支持 HuggingFace（与现有
  `model_cache` 模块范围一致，`ModelSourceKind.MODEL_CATALOG` 仍是占位）。
- 不重做 Storage/Model Cache 现有页面的独立操作能力——向导只是把它们的"创建"
  编排到新建集群的流程里，两个页面本身继续独立可用（向导创建的 Storage 卷、
  Model Cache 条目和手动创建的没有区别，共享同一套 store/API）。

---

## 2. 总体设计

### 2.1 前端：多步向导

`OptimizationClusterOverview.jsx` 里现有的 `Modal(showCreate)` 单表单替换为一个
带步骤指示器的向导 Modal（视觉上参照 `SubmitValidationPage.jsx` 的
`wizardStep`/步骤圆点实现），`size="lg"`：

```
┌───────────────────────────────────────────────────────────┐
│  ① 基本信息   ② 网络代理   ③ 软件版本   ④ Model Cache   ⑤ 确认  │
├───────────────────────────────────────────────────────────┤
│                     <当前步骤表单内容>                       │
├───────────────────────────────────────────────────────────┤
│                              [上一步]  [下一步 / 创建集群]    │
└───────────────────────────────────────────────────────────┘
```

- 每一步的本地表单状态合并进同一个 `wizardForm` 对象（不再是当前的
  `{ name, description, file }` 三字段，扩展为 §3 的完整 payload）。
- 步骤 2-4 顶部各有一个"跳过此步骤"/默认关闭的开关，关闭时不渲染该步骤的表单
  字段、不校验、提交时不带对应 payload 段。
- "创建集群"提交后，向导 **不会立即关闭**：进入一个"创建中"的进度视图（见
  §5 状态机），轮询集群的 provisioning 状态，直到所有已选步骤都完成/失败再允许
  关闭或重试单个失败的子步骤。这是与现状（同步创建、创建完立刻关闭弹窗）的
  行为差异，详见 §5。

### 2.2 后端：从"一次性同步创建"到"创建 + 后台编排"

现状 `POST /api/cluster/clusters` 是同步的：写 metadata + kubeconfig 文件，立刻
返回 201。这一步（§3 的 Step 1）保持同步不变——它本来就快，且是后续步骤的前置
依赖（没有 `cluster_id` 无法做代理配置、Storage 卷、Model Cache）。

Step 2-4 的处理**不能**塞进同一个同步请求里：

- Step 3（软件版本预热）可能触发 git clone + `pip install`
  （`_install_benchmark` 现状就要留 30 分钟超时），必须异步。
- Step 4（Model Cache）本来就是异步的（`ModelCacheService.provision()` 是
  "fire-and-forget background task"），且依赖 Step 4 里新建的 Storage 卷先
  变成 `READY`（`storage/service.py::create_volume_objects` 里 kubectl apply
  + 校验也是异步)。

因此新建集群的后端流程调整为：

1. `POST /api/cluster/clusters`（保持现有必填字段：`name`、`description`、
   `file`；新增可选字段见 §3）同步完成：
   - 写 Cluster metadata + kubeconfig（现状不变）。
   - 把 Step 2/3 提交的字段（代理配置、llm-d/llm-d-benchmark 版本）**同步**写入
     扩展后的 Cluster metadata（这些只是落盘配置，不涉及网络 I/O，可以同步）。
   - 如果 Step 4 启用了 Model Cache，**同步**校验入参（repo id 格式、token 非空等），
     但不阻塞等待 Storage 卷 ready 或下载完成。
   - 返回 `202`（而不是现状的 `201`——语义上更准确地表达"仍有后台工作")，
     响应体新增 `provisioning` 段（见 §5），前端据此决定是否需要展示进度视图。
   - 无任何可选步骤时（等价于现状），`provisioning` 为空/`null`，前端行为与
     今天完全一致（创建完立即关闭）。
2. 一个新的后台任务 `llm_d_bench/cluster/provisioning.py::provision_cluster(cluster_id)`
   （`asyncio.create_task`，与 `deployment_run_manager`、`model_cache` 现有的
   fire-and-forget 任务模式一致）按顺序执行已启用的子步骤：
   a. 若启用 Model Cache：调用 `storage.service` 创建一个 `local-disk` Storage
      卷（见 §4.4 关于自动配置的讨论），等待其 `READY`。
   b. 若启用 Model Cache：调用（新增的）
      `model_cache.jobs.create_pasted_token_secret()` 用用户提供的 `HF_TOKEN`
      在目标集群创建 Secret（见 §4.4），随后调用现有
      `ModelCacheService.request_download()` + `provision()`。
   c. 若启用软件版本锁定：调用（新增的、见 §4.3）
      `llm_d_bench/utils/repo_cache.py::ensure_cached(name, url, ref)` 分别为
      llm-d、llm-d-benchmark 预热缓存。
   - 每个子步骤更新 Cluster 的 provisioning 状态记录（见 §5），供前端轮询。
3. 前端轮询新增端点 `GET /api/cluster/clusters/{id}/provisioning` 直到所有
   子步骤 `ready`/`failed`。

---

## 3. 数据模型变更

### 3.1 `llm_d_bench/cluster/registry.py::Cluster`

当前 `Cluster` 是一个只有 4 个字段的 frozen dataclass。扩展为：

```python
@dataclass(frozen=True)
class Cluster:
    id: str
    name: str
    description: str
    created_at: str
    proxy: ProxyConfig | None = None          # 新增，见下
    llm_d_ref: str | None = None              # 新增：llm-d 版本号或 commit SHA
    llm_d_benchmark_ref: str | None = None    # 新增：llm-d-benchmark 版本号或 commit SHA
```

```python
@dataclass(frozen=True)
class ProxyConfig:
    mode: Literal["auto", "custom"] = "auto"
    # mode="custom" 时以下三个是生效值（用户手填）。
    http_proxy: str | None = None
    https_proxy: str | None = None
    no_proxy: str | None = None
    # mode="auto" 时以下是探测出来的快照（只读，随时可以重新探测覆盖）；
    # 探测失败时三个值都是 None，且 detection_error 非空。
    detected_http_proxy: str | None = None
    detected_https_proxy: str | None = None
    detected_no_proxy: str | None = None
    detected_at: str | None = None            # ISO 时间戳，最近一次探测成功/失败的时间
    detection_error: str | None = None        # 探测失败时的人类可读原因
```

- `mode="auto"`：由 §4.2 的探测流程写入 `detected_*`/`detected_at`/
  `detection_error`；运行时生效值取 `detected_http_proxy` 等（探测失败/为空时
  视为"无代理"，不再 fallback 到 Prism 后端进程自身的环境变量——那是旧设计,
  现在明确"自动"就是"探测这个目标集群"，不是"沿用后端进程"）。
- `mode="custom"`：忽略 `detected_*`，运行时生效值取 `http_proxy` 等手填值。
- metadata JSON 新增对应 key，`Cluster.from_dict`/`to_dict` 相应扩展；旧文件
  没有这些 key 时全部按 `None`/`mode="auto"` 且未探测处理，向后兼容不需要
  迁移脚本（首次读取一个旧集群时，`ready`/概览接口可以顺带触发一次补探测，
  或者干脆要求用户在集群详情页手动点一次"重新探测代理"，避免把探测这种
  有 I/O、可能较慢的操作悄悄塞进一个原本只是"查询"的接口——倾向后者，
  更符合现有代码"探测类操作都是显式端点"的风格，如 `cluster_is_ready()`
  是显式在 `list_clusters`/`overview` 里 await 的，但那只是一次 `--raw=/readyz`
  探活，量级不同）。

### 3.2 `llm_d_bench/cluster/models.py`

```python
class ProxyConfigDTO(StrictModel):
    mode: Literal["auto", "custom"] = "auto"
    http_proxy: str | None = Field(default=None, alias="httpProxy")
    https_proxy: str | None = Field(default=None, alias="httpsProxy")
    no_proxy: str | None = Field(default=None, alias="noProxy")
    detected_http_proxy: str | None = Field(default=None, alias="detectedHttpProxy")
    detected_https_proxy: str | None = Field(default=None, alias="detectedHttpsProxy")
    detected_no_proxy: str | None = Field(default=None, alias="detectedNoProxy")
    detected_at: str | None = Field(default=None, alias="detectedAt")
    detection_error: str | None = Field(default=None, alias="detectionError")


class HfTokenSecretCreateRequest(StrictModel):
    """独立的"新建 HF Token Secret"请求，不挂在某个 Model Cache 条目上。"""
    namespace: str = Field(min_length=1, max_length=253)
    # 缺省名带短 UUID 后缀防重名；用户也可以自己填，此时必须在该命名空间内唯一。
    name: str = Field(default_factory=lambda: f"hf-token-{uuid4().hex[:8]}", max_length=253)
    token: str = Field(min_length=1)


class HfTokenSecretRef(StrictModel):
    namespace: str
    name: str


class ModelCacheSeedRequest(StrictModel):
    """Step 4 payload；仅当用户未跳过该步骤时随创建请求一起提交。

    Storage 卷不再有"自动创建"的缺省容量/路径——`storage` 字段要么是一个已存在
    卷的 id，要么是用户在向导里手工填完的完整 `StorageVolumeCreateRequest`
    （与 Storage 页面手动新建时的字段完全一致，见 4.4）。
    """
    hf_token_secret: HfTokenSecretCreateRequest = Field(alias="hfTokenSecret")
    repo_id: str = Field(alias="repoId", pattern=_REPO_ID_PATTERN)  # 复用 model_cache 的正则
    revision: str = Field(default="main")
    storage: str | StorageVolumeCreateRequest  # 已有卷 id，或完整的新建卷表单


class ClusterRecord(StrictModel):
    id: str
    name: str
    description: str
    created_at: str = Field(alias="createdAt")
    ready: bool = False
    proxy: ProxyConfigDTO = Field(default_factory=ProxyConfigDTO)     # 新增
    llm_d_ref: str | None = Field(default=None, alias="llmDRef")            # 新增
    llm_d_benchmark_ref: str | None = Field(default=None, alias="llmDBenchmarkRef")  # 新增


class ClusterProvisioningStep(StrictModel):
    """Provisioning 子步骤的状态，供前端渲染进度视图。"""
    id: Literal["proxy-detection", "storage", "model-cache", "llm-d-repo", "llm-d-benchmark-repo"]
    status: Literal["skipped", "pending", "running", "ready", "failed"] = "skipped"
    detail: str | None = None       # 人类可读的当前动作，例如 "cloning llm-d@<sha>"
    failure_detail: str | None = Field(default=None, alias="failureDetail")


class ClusterProvisioningStatus(StrictModel):
    cluster_id: str = Field(alias="clusterId")
    steps: list[ClusterProvisioningStep]

    @property
    def done(self) -> bool:
        return all(step.status in ("skipped", "ready", "failed") for step in self.steps)
```

`POST /api/cluster/clusters` 的表单新增字段（仍是 `multipart/form-data`，因为
kubeconfig 是文件上传）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `proxy` | JSON 字符串（`{"mode": "auto"}` 或 `{"mode": "custom", "httpProxy": ..., ...}`） | 可选，缺省 `{"mode": "auto"}`；`mode="auto"` 时创建后由后台任务触发一次探测（§4.2） |
| `llmDRef` | string | 可选 |
| `llmDBenchmarkRef` | string | 可选 |
| `modelCacheSeed` | JSON 字符串（`ModelCacheSeedRequest`） | 可选，出现即代表 Step 4 未跳过 |

响应体扩展为：

```json
{
  "cluster": { "...ClusterRecord..." },
  "sessionId": "…",
  "provisioning": { "clusterId": "…", "steps": [ /* ClusterProvisioningStep[] */ ] }
}
```

`provisioning` 为 `null` 时代表没有任何后台子步骤（等价现状）。

---

## 4. 分步设计细节

### 4.1 Step 1：基本信息（沿用现状，不变）

名称、描述、kubeconfig 文件；提交后立即用现有 `registry.create_cluster()` 落盘，
拿到 `cluster_id` 供后续步骤使用。**向导内部**在用户点击"下一步"离开 Step 1
时才真正调用创建接口（而不是等到最后一步"确认"才创建）——因为 Step 2-4 都需要
一个已经存在的 `cluster_id`（尤其是 kubeconfig 需要先落盘，Step 4 的 Storage/
Model Cache 才能对目标集群下发 kubectl 命令）。若用户在 Step 2-4 中途取消，
向导需要调用 `DELETE /api/cluster/clusters/{id}` 回滚（复用现状"删除集群"逻辑；
因为此时还没有 Storage 卷，§8.4 新增的"集群下有 Storage 时禁止删除"检查不会
拦下这次回滚）。

> 这是一个有意的设计取舍：把"创建"拆成"Step 1 立即创建 + Step 2-4 是后续 PATCH"，
> 而不是"收集完整个向导表单，最后一次性提交"。理由：kubeconfig 校验本身就可能
> 失败（文件格式错、无法连接集群），应该在 Step 1 就给用户反馈，而不是让他填完
> 所有 4 步之后才发现最基础的一步就不通。

### 4.2 Step 2：网络代理

**语义澄清（已与需求方确认）**：勾选"沿用集群自身代理"，指的是**从目标 k8s
集群自动探测该集群自己配置的代理**，不是"沿用 Prism 后端进程自己的环境变量"
（旧草案的假设是错的，已废弃）。

表单字段：

```
( ) 自动探测此集群的代理（推荐）
    [已探测] HTTP_PROXY=http://10.x.x.x:3128  HTTPS_PROXY=...  NO_PROXY=...
             （探测于 2024-xx-xx 12:00，[重新探测]）
    或
    [探测失败] 未能从集群探测到代理配置：<原因>。将视为"无代理"运行，
             如实际需要代理，请切换到"自定义"手动填写。
( ) 自定义此集群的代理
    HTTP_PROXY  [__________]
    HTTPS_PROXY [__________]
    NO_PROXY    [__________]
```

**探测机制**：k8s 本身没有"集群级代理"这个一等公民概念（代理通常是各节点
containerd/docker/kubelet 的运行时配置，或者是 `/etc/environment` 里的系统级
环境变量），因此探测只能"用一个能读到节点/系统配置的手段去猜"。提案：

1. 向目标集群下发一个一次性 **诊断 Job**（`kind: Job`，`restartPolicy: Never`，
   `activeDeadlineSeconds` 给一个较短的超时，例如 60s；沿用 `deploy/runtime`
   现有的"临时 Job + 轮询 + 清理"模式），Job 内单个容器做两件事并把结果写到
   容器 stdout（由后端读取 `kubectl logs` 拿结果，无需额外 API）：
   - 直接读该容器自身继承到的 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`/小写变体
     环境变量（多数集群的 kubelet 会把节点级代理配置透传给容器，这是最常见、
     成功率最高的路径）；
   - 如果上面为空，尝试 hostPath 只读挂载 `/etc/environment`（Debian/Ubuntu）
     与 `/etc/profile.d/proxy.sh`（如果存在）做正则提取，作为兜底。
2. **已知限制（写进文档，不隐藏）**：
   - 若集群启用了较严格的 PodSecurity Admission（`restricted` profile）会
     直接拒绝 hostPath 挂载，此时探测 Job 只能拿到"容器继承的环境变量"这一条
     路径，测不到就是测不到，直接判定"未检测到代理"（不是报错，是"当前集群
     没有代理"的合理结果之一）。
   - 探测结果只是"当前时刻的一次快照"，不会持续同步；集群侧代理配置变了，
     需要用户手动点"重新探测"刷新（不做定时轮询，成本收益不划算）。
   - 探测失败/查不到时，**不再 fallback 到任何其他来源**（不读 Prism 后端
     自己的环境变量）——语义上"自动探测"就是只信任探测结果，查不到就是
     "这个集群没有代理"，避免出现"探测拿到了 A，但因为兜底又混入了 Prism
     进程的 B"这种混乱结果。
   - 若用户认为探测有误/环境比较特殊，直接切到"自定义"手动填即可，这是
     最终的兜底方案，保证功能可用性不依赖探测成功率。
3. Phase 划分见 §8：诊断 Job 探测属于新基础设施，风险高于其余几步，建议单独
   拆一个 Phase，允许先以"自定义"手填代理作为 Phase 1 唯一可用选项上线
   （即"自动探测"按钮先禁用/隐藏），探测能力在 Phase 2 补上。

**运行时如何生效**：`PATCH /api/cluster/clusters/{id}` 保存 `ProxyConfig` 后
（`mode="auto"` 时由后台 Provisioning 任务触发一次探测并回写 `detected_*`
字段；`mode="custom"` 时直接生效手填值），
`llm_d_bench/utils/kubernetes.py::kubeconfig_environment()` 与
`model_cache/jobs.py::_proxy_environment()` 改为优先读取该集群 `ProxyConfig`
的"生效值"（`custom` 用手填三个值；`auto` 用 `detected_*` 三个值，均为空则
不设置代理相关环境变量），不再读 `os.environ`，确保：

- Model Cache 下载 Job（`jobs.py`）
- Deploy 侧起的 Pod（`deploy/runtime/composition.py::_model_environment`，
  目前也是读 `os.environ` 的代理，同样迁移为"读该集群的 `ProxyConfig` 生效值"）
- 未来任何需要访问公网的集群内 workload

都统一走"集群级代理配置，缺省回落到进程级默认"这一条规则，而不是像现状一样
散落在各模块里各自读 `os.environ`。

### 4.3 Step 3：软件版本（llm-d / llm-d-benchmark）

表单字段：

```
llm-d 版本/commit         [main ▾]  (下拉常用 tag + 自由输入 commit SHA)
llm-d-benchmark 版本/commit [87d03da…] (默认值 = 当前 _BENCHMARK_REVISION)
```

**后端改造（复用 + 泛化现有两套仓库缓存，而不是重新发明）：**

1. 新增 `llm_d_bench/utils/repo_cache.py`，把 `evaluate/router.py` 里
   `_managed_benchmark_root`/`_install_benchmark`（clone → checkout → 可选
   构建步骤 → 文件锁防并发）的通用部分抽出来：

   ```python
   async def ensure_cached(
       *, name: str, repository: str, ref: str,
       build: Callable[[Path], None] | None = None,
   ) -> Path:
       """返回 <cache_root>/<name>/<key(repository, ref)>，缺失时 clone+checkout（+可选 build），
       文件锁防并发重复安装；`name` 区分 llm-d / llm-d-benchmark 等不同仓库的缓存桶。"""
   ```

   `cache_root` 默认 `~/.cache/llm-d-bench/repos`（与既有 `~/.cache/llm-d-bench/*`
   系列目录风格一致；`evaluate` 现有的 `~/.cache/llm-d-bench/backends/<hash>`
   在下一次大版本里收敛迁移到 `repos/llm-d-benchmark/<ref>`，本提案第一版先
   保持 `evaluate` 现状不动、只让新代码走新工具函数，避免一次性大范围改动
   现有稳定路径）。
2. `monitoring/cluster_stack/repo.py` 改为接受 `ref` 参数（当前硬编码
   `--branch main`），缺省仍是 `main`（不破坏现状），有 `ref` 时用
   `ensure_cached(name="llm-d", repository=_LLM_D_REPO_URL, ref=ref)`。
3. `evaluate/router.py::_managed_benchmark_root` 保持现有签名/行为不变
   （避免影响正在跑的 evaluate 任务与其现有的 `~/.cache/llm-d-bench/backends`
   缓存路径），新增一个"若请求未显式传 repository/revision，且当前
   `cluster_session_id` 对应的 Cluster 有 `llm_d_benchmark_ref`，则以此为默认
   值"的解析优先级（今天的优先级是"请求体 > 环境变量默认值"，改为"请求体 >
   集群默认值 > 环境变量默认值"）。
4. Cluster 创建向导的后台任务在 Step 3 未跳过时，分别对 llm-d、
   llm-d-benchmark 调用一次 `ensure_cached(...)`（只预热，不立即使用），
   让"后台看不见的等待"提前到创建集群这一步，而不是用户第一次点"运行
   evaluate"时才等一个几分钟的 git clone + pip install。

### 4.4 Step 4：Model Cache（可选）

表单字段（**已按需求方澄清修正：不做任何"自动/缺省"，Storage 部分是完整的
手工表单，与 Storage 页面手动建卷一模一样**）：

```
[x] 现在就为此集群预热一个模型缓存

── HuggingFace Token ──────────────────────────────────
命名空间   [下拉，列出该集群的全部 namespace]
Secret 名  [hf-token-a1b2c3d4]  （默认带短 UUID 后缀防重名，可编辑；
                                  校验：所选命名空间下不能已存在同名 Secret）
Token 值   [__________________]  (password 输入框)

── 模型 ────────────────────────────────────────────────
repo id     [meta-llama/Llama-3.1-8B-Instruct]
revision    [main]

── Storage 位置 ────────────────────────────────────────
( ) 使用已有 Storage 卷：[下拉，仅列出该 cluster_id 下 kind=local-disk/nfs 且
                          READY 的卷]
( ) 新建 Storage 卷——以下与 Storage 页面"新建卷"表单完全一致，没有任何缺省值，
    需要用户手工填完：
    kind          ( ) local-disk  ( ) nfs  ( ) ...（同 StorageVolumeCreateRequest）
    capacity      [__________]  （必填，不给缺省值）
    hostPath      [__________]  （kind=local-disk 时必填，不给缺省值）
    nodeSelector  [__________]  （按 kind 展开对应字段，逐一照抄现有表单）
    readOnly      [ ]
    purposes      [ ] model-cache  [ ] ...
```

**依赖关系与落地方式（已按需求方澄清重新设计）：**

- **HF Token Secret 不再是 Model Cache 内部的一个新 `TokenSourceMode`**，而是
  拆成一个独立、通用的动作："在用户指定的命名空间下创建一个装 `HF_TOKEN` 的
  Secret"。新增一个不挂在任何 Model Cache 条目下的端点：

  ```
  POST /api/cluster/clusters/{cluster_id}/hf-token-secrets
  Body: HfTokenSecretCreateRequest { namespace, name?, token }
  Resp: HfTokenSecretRef { namespace, name }
  ```

  实现直接复用 `deploy/runtime/composition.py::create_model_secret_from_token()`
  的 manifest 结构（`stringData: {HF_TOKEN: token}`），但改成显式
  **"不存在则创建，已存在则 409"**（用 `kubectl get secret <name> -n <ns>`
  先查一次，或者直接 `kubectl create secret`——它本身就是"已存在则报错"语义，
  不用 `kubectl apply`，避免像 Deploy 现有逻辑那样静默覆盖同名 Secret）。
  重复校验逻辑与 `cluster/service.py::list_model_secrets()` 复用同一个
  "list all secrets across namespaces" 调用，也可以直接做一次精确的
  `kubectl get secret <name> -n <namespace>`（更省资源，二选一，实现时定）。
  向导默认名 `hf-token-<uuid4().hex[:8]>`；用户改名后重新校验一次。
- Secret 建好后，Model Cache 条目**照常使用现有的 `TokenSourceMode.EXISTING_SECRET`**
  （`namespace`/`name` 指向刚创建的 Secret），完全复用现成的、已经支持跨命名空间
  `copy_model_secret()` 的成熟路径——**不需要新增任何 `TokenSourceMode` 枚举值**，
  这是相比上一版草案的关键简化：向导只是"先按用户填的信息建一个 Secret，再把
  它当成"已存在的 Secret"接到 Model Cache 请求里"，语义、安全模型、落盘格式
  都完全复用现状，没有新的特殊分支需要维护。
- Storage 卷：**没有任何自动创建/缺省值**。用户要么选一个已有的 READY 卷，
  要么在向导里把 Storage 页面那张手动建卷表单的所有字段都填一遍
  （`StorageVolumeCreateRequest` 原样搬进向导，字段、校验规则、默认值——包括
  "没有默认值"这件事——都跟 Storage 页面保持完全一致，不重新发明一套）。
  向导后台任务在 Step 1 创建的 `cluster_id` 下调用
  `storage.service.StorageVolumeService.create()`，成功后拿到新卷的
  `volume_id`，等它变为 `READY` 后继续下一步。
- 无论是"选已有卷"还是"新建卷"，Storage 卷 `READY` 后，后台任务复用现有
  `ModelCacheService.request_download()` + `provision()`，与今天从 Model Cache
  页面手动发起下载完全是同一条代码路径，只是发起方是向导的后台任务而不是
  用户点击。

### 4.5 Step 5：确认

只读汇总 Step 1-4 的取舍（跳过的步骤显示"未启用"），一个"创建集群"按钮。
点击后如果 Step 1 已经在向导中途创建过集群（见 §4.1），这一步实际发出的是
`PATCH /api/cluster/clusters/{id}`（写入 Step 2/3 的配置、启动 Step 4 的
后台任务），而不是再发一次 `POST`。

---

## 5. Provisioning 状态机

```
                 ┌─────────┐
   (未启用该步骤) │ skipped │
                 └─────────┘

   (已启用)  ┌─────────┐    ┌─────────┐    ┌───────┐
             │ pending │ →  │ running │ →  │ ready │
             └─────────┘    └─────────┘    └───────┘
                                  │
                                  ▼
                             ┌────────┐
                             │ failed │ ──(用户可对单个子步骤重试)──┐
                             └────────┘                          │
                                  ▲───────────────────────────────┘
```

- 五个子步骤（`proxy-detection`、`storage`、`model-cache`、`llm-d-repo`、
  `llm-d-benchmark-repo`）相互独立地推进状态；`model-cache` 依赖 `storage`
  先 `ready`（若 `storage` `failed`，`model-cache` 直接标记 `failed`，`detail`
  说明原因，不重复报错）；`proxy-detection` 只在 `mode="auto"` 时才不是
  `skipped`，且它是"尽力而为"的探测，探测失败也只是把结果标为 `ready` +
  `detail="未检测到代理，已按无代理运行"`，**不算作 `failed`**（代理探测不到
  是一个合理的最终状态，不应该拖慢/挡住整个向导的完成）。
- `GET /api/cluster/clusters/{id}/provisioning` 供前端轮询（复用 Model Cache
  页面现有的轮询间隔约定）。全部子步骤进入终态（`skipped`/`ready`/`failed`）后
  前端停止轮询。
- 单个 `failed` 的子步骤可以单独重试（`POST
  /api/cluster/clusters/{id}/provisioning/{step_id}/retry`），不需要重新走一遍
  整个向导——例如 Model Cache 下载因为网络抖动失败，用户只重试这一项；
  `proxy-detection` 的"重新探测"复用同一个重试端点。
- 向导 Modal 在所有子步骤到终态前可以被最小化/关闭（后台任务不因为关闭弹窗而
  取消），用户可以随时从集群列表页重新打开"查看创建进度"。这与 Model Cache
  页面现状"关闭页面不影响后台下载 Job 继续跑"的用户预期一致。

---

## 6. 持久化布局变更小结

**Provisioning 状态存的是什么、为什么要落盘（详见 §5 状态机）**：Step 2-4 的
子步骤是异步后台任务，前端要靠轮询知道"现在跑到哪一步、成功/失败/详情"；
这份"每个子步骤当前状态"的临时记录就是 Provisioning 状态。若只放内存
（进程重启就丢），前端轮询会突然拿到"查无此状态"，用户体验上像是"创建卡住
了"；因此决定落盘，具体存放位置见下表最后一行（**独立文件**，理由见旧 §7
问题 2 的讨论：与 Cluster metadata 分开写，避免每次子步骤心跳都重写整份
Cluster 记录、也避免和 `registry.py` 现有的 metadata 读写逻辑耦合）。

| 数据 | 现状路径 | 本提案路径 | 变更 |
|---|---|---|---|
| Cluster metadata | `<clusters_dir>/<id>.json` | 不变，新增 `proxy`/`llmDRef`/`llmDBenchmarkRef` 字段（`proxy` 含 `detected_*`/`detected_at`/`detection_error` 探测快照） | 扩展 |
| Storage 卷记录 | `~/.cache/llm-d-bench/storage/volumes/*.json` | 不变（Step 4 新建卷调用现有 create 逻辑，落盘位置不变） | 无 |
| HF Token Secret | 无对应本地记录（Secret 本身活在目标 k8s 集群里） | 不新增本地记录；仅在 Model Cache 条目的 `TokenSourceMode.EXISTING_SECRET.namespace/name` 里引用 | 无新增持久化 |
| Model Cache 条目 | 现有 `model_cache/store.py` 路径 | 不变，继续用现有 `EXISTING_SECRET` 分支，不新增枚举值 | 无 |
| llm-d 仓库缓存 | `~/.llm-d-bench/llm-d`（无版本区分） | `~/.cache/llm-d-bench/repos/llm-d/<ref>`（新代码路径；旧路径继续作为 `monitoring` 现状的默认无 `ref` 场景兜底，不强制迁移） | 新增按 ref 缓存 |
| llm-d-benchmark 缓存 | `~/.cache/llm-d-bench/backends/<hash>` | 不变（本提案第一版不迁移） | 无 |
| **Provisioning 状态** | 无 | **新增，独立文件 `<clusters_dir>/<id>.provisioning.json`**（与 Cluster metadata 分开存取；即使后端进程重启，正在进行/已完成的子步骤状态也不丢；集群创建完全结束（全部子步骤终态）后可选择性地清理，也可以永久保留作为"这个集群创建时都做了什么"的历史记录） | 新增 |

---

## 7. 已确认的设计决策（原开放问题，均已由需求方拍板）

1. **"沿用集群自身代理"的准确语义**：**从目标集群自动探测**，不是"沿用 Prism
   后端进程的环境变量"。落地为一个诊断 Job 探测流程，见 §4.2。
2. **Provisioning 状态存在哪里**：独立文件 `<clusters_dir>/<id>.provisioning.json`
   （见 §6 最后一行），不合并进 Cluster metadata。
3. **自动创建的 Storage 卷容量/hostPath 缺省值**：**不做任何缺省值**。Step 4
   的 Storage 部分就是把 Storage 页面手动建卷的表单原样搬进向导，用户必须
   自己填完全部字段（capacity、hostPath 等），向导不提供"一键默认"选项。
4. **`TokenSourceMode.PASTE` 的 Secret 命名空间与命名**：命名空间由用户在
   向导里选择（下拉列出该集群的全部 namespace）；名字默认
   `hf-token-<uuid4().hex[:8]>`（短 UUID 防重名），用户可改，改名后校验
   "该命名空间下不能已存在同名 Secret"（409 拒绝）。**架构上简化为**：不新增
   `TokenSourceMode.PASTE` 枚举值，而是先用一个独立端点建好 Secret，再让
   Model Cache 条目按现有 `EXISTING_SECRET` 模式引用它（见 §4.4）。
5. **Step 4 的 Storage 是否"自动创建"**：不是。用户手工配置完整表单后，
   向导调用现有 Storage 创建接口来创建——与直接去 Storage 页面手动建卷是
   同一条代码路径，向导只是把这个表单内嵌在了流程里，减少用户跳转。

---

## 8. 分阶段落地建议

- **Phase 1**：向导 UI 外壳（步骤指示器、跳过逻辑）+ Step 1（不变）+ Step 2
  的"自定义代理"分支（`mode="custom"` 手填三个值落盘 + `kubeconfig_environment()`/
  `_proxy_environment()` 读取集群级配置的改造）。**"自动探测"分支（诊断 Job）
  在 Phase 1 先禁用/隐藏**，因为它依赖新的诊断 Job 基础设施，风险与工作量都
  高于其余几步，不应该阻塞"自定义代理"这个立即有价值、实现简单的部分先上线。
- **Phase 2**：Step 2 的"自动探测"分支（诊断 Job + hostPath 兜底 + 已知限制的
  优雅降级）+ Step 3（`repo_cache.py` 抽取 + `monitoring/cluster_stack/repo.py`
  支持 `ref` 参数 + evaluate 侧"集群默认版本"解析优先级）。
- **Phase 3**：Step 4（HF Token Secret 独立创建端点 + `EXISTING_SECRET` 复用 +
  Storage 手工表单内嵌 + Provisioning 状态机 + 单步重试）。这一步依赖 Phase 1
  的 provisioning 轮询基础设施，工作量最大，建议放最后。
- 每个 Phase 都应该在"用户全程跳过 Step 2-4"时保持与现状完全一致的行为
  （回归测试的核心断言）。
