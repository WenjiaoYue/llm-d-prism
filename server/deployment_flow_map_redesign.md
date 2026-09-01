# Flow Map 流量数据源重设计（`users → 入口` 修正）

> 范围：仅针对前端 **Flow Map** 页面（`DeploymentProfilingPanel.jsx` 的 Sankey 图）的流量数据来源，不涉及 Grafana。

## 1. 背景与问题

当前 Flow Map 里，`users → 第一个服务节点` 这条边的流量来自**绑定的 simulation task**（aiperf / trace replayer 的 `live_summary` / `completion_timeline`），而不是 Prometheus；其余所有 hop（`epp → prefill → decode` 以及各 stage 的失败分流）都来自 Prometheus 的 per-role 查询。

> 附：后端 `build_flow_map` 已经返回了 `edges`，但前端 `buildSankeyOption` 实际忽略 `edges`、只消费 `components` + `simulation` 重建 Sankey。重设计沿用这一现状，只改数据来源，不做大重构。

由此带来三个问题：

1. **数据源不一致**：入口是客户端任务产物，下游是服务端指标，两个口径对不齐。
2. **依赖客户端工具**：没有绑定 simulation task、或 task 跑完后，入口流量会归零/陈旧。
3. **语义错位**：入口的 `client_timeout` / `4xx` 是客户端视角分类，服务端指标里没有直接对应项（见 §4 盲区）。

## 2. 真实指标清单（以代码 `monitoring/profiling/service.py` 为准）

> 之前文档里的 `inference_model_request_total`、`vllm:request_failure_total`、`vllm:num_aborted_requests_total` 在代码里**都不存在**。

### 2.1 EPP / 网关（llm-d）

| 指标 | 类型 | 含义 |
| :--- | :--- | :--- |
| `llm_d_epp_request_total` | counter | EPP 收到的请求总数（**无 status 标签**，当前无法区分成功/拒绝） |
| `llm_d_epp_request_running` | gauge | EPP 当前在途请求数 |
| `llm_d_epp_request_input_tokens_sum` | counter | 输入 token 总数 |
| `llm_d_epp_request_output_tokens_sum` | counter | 输出 token 总数 |

### 2.2 vLLM

| 指标 | 类型 | 含义 |
| :--- | :--- | :--- |
| `vllm:request_success_total` | counter（带 `finished_reason`） | **完成的**请求总数（所有结束原因） |
| `vllm:num_requests_waiting` | gauge | 排队等待并发数 |
| `vllm:num_requests_running` | gauge | 正在运行并发数 |
| `vllm:prompt_tokens_total` / `vllm:generation_tokens_total` | counter | 输入 / 输出 token 总数 |
| `vllm:kv_cache_usage_perc` | gauge | KV cache 占用（0..1） |
| `vllm:prefix_cache_hits_total` / `_queries_total`（含 `external_` 前缀） | counter | 前缀缓存命中 / 查询 |

### 2.3 成功 / 失败口径（代码常量）

- 成功：`finished_reason=~"stop|length|repetition"`
- 失败：`finished_reason=~"abort|error"`
  - `abort` = 客户端中断 / 取消（服务端观察到的断开）
  - `error` = 服务端执行报错（如 CUDA OOM / transport error）

### 2.4 `role` 不是指标 label

`prefill` / `decode` 由 pod label `llm-d.ai/role` 或 pod 名推断而来，PromQL 用 `pod=~"..."` 匹配具体 pod 名，而不是 `role=~"..."`。

## 3. 目标设计

### 3.1 `users → 入口` 的流量（arrival 主线）

用**第一个服务节点的 Prometheus 指标**取代 `simulation.arrival_request_rate`。入口流量取新增字段 `arrival_request_rate`（**到达速率**），它按流量守恒重建，能捕获"完成速率"在排队积压期漏掉的突发：

$$\text{arrival} = \underbrace{\text{rate}(vllm:request\_success\_total)}_{\text{离开系统（含 abort/error）}} + \underbrace{\frac{d}{dt}\left(vllm:num\_requests\_waiting + vllm:num\_requests\_running\right)}_{\text{系统内积压变化率}}$$

- **有 EPP**：`llm_d_epp_request_total` 计数的是"收到"的请求，本身就是到达率，`arrival_request_rate` 直接等于 `request_rate`。
- **无 EPP（prefill / decode 为入口）**：vLLM 只有完成计数（`request_success_total`），`arrival_request_rate` = 完成速率 + `deriv(waiting)` + `deriv(running)`（PromQL 见 §5）。用户瞬间打入 1000 个请求、全部堵在队列里时，deriv 项能在 1 个 scrape 周期内把到达速率推到 ~1000，而不是等它们完成才 +1。

前端 `present[0]` 即第一个 stage 的 component 聚合值：

- **ok 主线**取 `present[0].arrival_request_rate - client_timeout_rate - backend_error_rate`（到达速率先扣掉 abort/error 分流，余下的进 ok 主线）；`arrival_request_rate` 缺失时依次兜底 `request_rate` → `success_request_rate`。
- **失败分流**取 `present[0].client_timeout_rate`（abort）与 `present[0].backend_error_rate`（error），见 §3.2。

这样 `users` 出边总量 = `arrival_request_rate`，且 `users → 入口` ≥ `入口 → 下一级`（稳态取等，积压建立期严格大于），正是排队缓冲的体现。`request_rate`（完成速率）仅作为 arrival 缺失时的兜底。

> 窗口说明：本实现沿用代码库统一的 `RATE_WINDOW=10s`（scrape 间隔 5s，`rate`/`deriv` 需至少 2 个样本才非空），比通用推导里的 `[1m]` 更灵敏，代价是队列变化率更抖动。

### 3.2 `users → 入口` 的失败分流

用第一个 stage 自己的失败指标取代 `simulation.client_timeout_rate` / `backend_error_rate`：

- 把 `abort` 映射为 `timeout`（客户端中断），`error` 映射为 `backend error`。
- 需要后端把当前合并的 `failed_request_rate` 拆成两个独立查询：
  - `irate(vllm:request_success_total{finished_reason="abort"}[10s])`
  - `irate(vllm:request_success_total{finished_reason="error"}[10s])`

### 3.3 保留 simulation 的场景

仅在需要展示"纯客户端超时（服务端完全没看到）"这一类时，才允许退回到客户端数据，并在图上明确标注 `client-observed`（见 §4）。

## 4. 语义盲区（无法完全消除）

| 客户端分类 | 服务端 Prometheus 能否观测 | 说明 |
| :--- | :--- | :--- |
| 正常完成 | ✅ `finished_reason=stop/length/repetition` | |
| 客户端超时 / 断开（服务端感知到） | ✅ `finished_reason="abort"` | |
| 服务端执行报错 | ✅ `finished_reason="error"` | |
| **纯客户端超时（客户端没收到任何 HTTP 响应就放弃，服务端未感知）** | ❌ 不可观测 | 请求没走完服务端生命周期，任何 vLLM 计数器都不会记它 |
| 入口层 HTTP 拒绝（429/400/503） | ⚠️ 仅 EPP 可观测 | 当前 `llm_d_epp_request_total` 无 status 标签，需加标签才能区分 |

这正解释了为什么当前代码用 simulation 数据——只有客户端能看到"纯超时"这一分类。重设计后的取舍：

- **默认（推荐）**：入口统一用 Prometheus（§3），接受"纯客户端超时"这一分类缺失（它会体现在服务端 `abort` 里，只是有延迟 / 少量漏记）。
- **可选增强**：给 EPP 的 `llm_d_epp_request_total` 加 `status` 标签（2xx / 4xx / 5xx / 499），入口层的 Total / Accepted / Rejected / Aborted 完全服务端自报，彻底摆脱 tasks。

## 5. 落地改动清单

### Backend（`llm_d_bench/monitoring/profiling/service.py`）

1. `_role_queries` 增加 `client_timeout_rate`（abort）与 `backend_error_rate`（error）两个独立查询（prefill / decode 分支）。
2. `_role_queries` 增加 `arrival_request_rate` 查询：
   - EPP：等于 `request_rate`（`llm_d_epp_request_total` 已是到达计数）。
   - prefill / decode：`sum by (pod) (irate(vllm:request_success_total{...}[10s])) + sum by (pod) (deriv(vllm:num_requests_waiting{...}[10s])) + sum by (pod) (deriv(vllm:num_requests_running{...}[10s]))`。
3. `FlowMapInstance` / `FlowMapComponent`（`models.py`）增加 `arrival_request_rate` / `client_timeout_rate` / `backend_error_rate` 字段。
4. （可选）EPP 增加 status 标签拆分。

### Frontend（`DeploymentProfilingPanel.jsx`）

1. `buildSankeyOption` 中 `users` 节点的 `flow.success` 改为 `present[0].arrival_request_rate - client_timeout_rate - backend_error_rate`（缺失时依次兜底 `request_rate` → `success_request_rate` → 实例求和），不再用 `simulation.arrival_request_rate`。
2. `users` 节点的 `clientTimeout` / `clientBackend` 改为取 `present[0]` 的 `client_timeout_rate` / `backend_error_rate`（abort → timeout，error → backend）。
3. 移除 `simulation` 入参与 `data.simulation` 消费；纯客户端超时（服务端不可观测，见 §4）暂不展示，如需可后续加 `client-observed` 标注叠加。
