# Configuration Architecture & API Design

## 1. Workflow

Configuration 模块的用户流程从 **Candidate Source** 开始。

用户选择 Candidate Source 后，可以看到该 Source 下对应的一个或多个 Configuration File。用户可以查看、选择并进一步修改这些配置。用户点击生成/确认后，后端自动执行 Capability Check、Normalize 和 Validate；这些后端步骤不需要单独暴露给用户。

```text
┌───────────────────────────────┐
│ 1. Select Candidate Source    │
│ AIC / Baseline / PD / EPD     │
│ Tiered Cache / Historical     │
│ Manual                        │
└───────────────┬───────────────┘
                ▼
┌───────────────────────────────┐
│ 2. View Configuration Files   │
│ 展示该 Source 下的配置文件     │
└───────────────┬───────────────┘
                ▼
┌───────────────────────────────┐
│ 3. Select / Edit Config       │
│ 选择一个或多个配置文件         │
│ 用户可以继续修改配置           │
│ Manual: Form / YAML Upload    │
└───────────────┬───────────────┘
                ▼
         User clicks Generate
                │
                ▼
        POST /configurations/resolve
                │
                ▼
┌───────────────────────────────┐
│ Backend Capability Check      │
│ AIC: Model × Hardware         │
│ 用户无感知                    │
└───────────────┬───────────────┘
                │
        Unsupported ──→ Return error
                │ Supported
                ▼
┌───────────────────────────────┐
│ Normalize                     │
│ 统一字段 / 结构 / 默认值      │
└───────────────┬───────────────┘
                ▼
┌───────────────────────────────┐
│ Validate                      │
│ 配置 / 资源 / 兼容性校验      │
└───────────────┬───────────────┘
                │
          Invalid ──→ Return error
                │ Valid
                ▼
┌───────────────────────────────┐
│ CandidateConfig               │
│ type = baseline/pd/epd/...    │
└───────────────┬───────────────┘
                ▼
       POST /configurations/render
                │
                ▼
┌───────────────────────────────┐
│ Render                        │
│ CandidateConfig → 部署结构    │
└───────────────┬───────────────┘
                ▼
┌───────────────────────────────┐
│ Deployable Configuration      │
│ type + format + content       │
└───────────────┬───────────────┘
                ▼
        POST /configurations/save
                │
                ▼
┌───────────────────────────────┐
│ Configuration File            │
│ type + file + metadata        │
└───────────────┬───────────────┘
                ▼
              Deploy
```

### 用户可见与后端内部步骤

| 阶段 | 用户是否可见 | 说明 |
|---|---:|---|
| Select Candidate Source | Yes | 选择配置来源 |
| View Configuration Files | Yes | 查看该 Source 下已有配置 |
| Select / Edit Configuration | Yes | 选择一个或多个配置，并可修改 |
| Capability Check | No | 后端自动检查 Model × Hardware |
| Normalize | No | 后端统一配置结构 |
| Validate | No | 后端校验配置合法性和兼容性 |
| Render | 可作为生成动作结果 | 生成 Deployable Configuration |
| Save | 可作为保存动作结果 | 保存最终 Configuration File |


---

## 2. Candidate Source

### Purpose

用户首先选择配置来源。

| Candidate Source | 说明 |
|---|---|
| `aic` | AIC Prediction 产生的配置 |
| `baseline_search` | Baseline Search 结果 |
| `pd_search` | PD Search 结果 |
| `epd_search` | EPD Search 结果 |
| `tiered_cache_search` | Tiered Cache Search 结果 |
| `historical` | Historical Results |
| `manual` | 用户手动提供配置 |

> Candidate Source 表示“配置从哪里来”，不表示最终部署类型。

建议字段：

```yaml
candidate_source:
  name:
  run_id: optional
  result_id: optional
```

---

## 3. Source Configuration

### Purpose

Candidate Source 下对应的具体配置文件。

用户选择 Candidate Source 后，应能看到该 Source 下可用的 Configuration Files，并可以：

- 查看配置内容
- 选择一个或多个配置
- 修改选中的配置
- 再提交生成 CandidateConfig

### Source Configuration 入口

| Source | Configuration 来源 | 用户操作 |
|---|---|---|
| AIC | AIC Prediction 结果 | 查看 / 选择 / 修改 |
| Baseline Search | Baseline Search 生成的配置 | 查看 / 选择 / 修改 |
| PD Search | PD Search 生成的配置 | 查看 / 选择 / 修改 |
| EPD Search | EPD Search 生成的配置 | 查看 / 选择 / 修改 |
| Tiered Cache Search | Tiered Cache Search 生成的配置 | 查看 / 选择 / 修改 |
| Historical | 历史 Run / Result 中保存的配置 | 查看 / 选择 / 修改 |
| Manual | Form Input / YAML Upload | 创建 / 修改 |

```text
┌──────────────────────────────┐
│ Candidate Source            │
└─────────────┬────────────────┘
              ▼
┌──────────────────────────────┐
│ Available Configuration Files│
│ config-a.yaml               │
│ config-b.yaml               │
│ config-c.yaml               │
└─────────────┬────────────────┘
              ▼
┌──────────────────────────────┐
│ Select Configuration(s)     │
└─────────────┬────────────────┘
              ▼
┌──────────────────────────────┐
│ View / Edit Configuration   │
└─────────────┬────────────────┘
              ▼
      POST /configurations/resolve
```

### Manual Configuration

```text
┌────────────────────────┐
│ Manual Configuration   │
└────────────┬───────────┘
             │
      ┌──────┴───────┐
      ▼              ▼
┌─────────────┐  ┌─────────────┐
│ Form Input  │  │ YAML Upload │
└──────┬──────┘  └──────┬──────┘
       │                │
       └────────┬───────┘
                ▼
┌────────────────────────┐
│ View / Edit Config     │
└────────────┬───────────┘
             ▼
      Resolve Workflow
```

| Mode | 输入 |
|---|---|
| Form Input | 用户在 Prism UI 填写 `type` 和对应参数 |
| YAML Upload | 用户上传已有 YAML 配置文件 |

Manual YAML 也必须进入后续 Capability Check / Normalize / Validate。


---


## 4. Backend Capability Check

### Purpose

用户点击生成后，后端在生成 CandidateConfig 前自动调用 AIC：

```text
Model × Hardware → Supported ?
```

这是 **backend internal step**，用户不需要单独操作。

```text
┌───────────────────────┐
│ Source Configuration  │
└───────────┬───────────┘
            ▼
┌───────────────────────┐
│ Extract Model/Hardware│
└───────────┬───────────┘
            ▼
┌───────────────────────┐
│ AIC Capability Check  │
└───────────┬───────────┘
            │
       ┌────┴────┐
       ▼         ▼
 Supported   Unsupported
    │            │
    ▼            └──→ Return reason
 Normalize
```

### Input

Model / Hardware 参数由 Source Configuration 或目标 Cluster context 中获取。

| 参数 | 说明 |
|---|---|
| `model.id` | Model ID |
| `model.revision` | 可选版本 |
| `hardware.accelerator_type` | GPU / XPU 等 |
| `hardware.accelerator_model` | 实际 hardware model |
| `hardware.accelerator_count` | 可用设备数量 |
| `hardware.accelerator_memory` | 设备显存 |

### Output

| 字段 | 说明 |
|---|---|
| `supported` | Model × Hardware 是否支持 |
| `reason` | 不支持原因 |
| `constraints` | TP / replicas / memory 等限制 |

> Capability Check 不再作为 Prism UI 的独立 Workflow Step，也不需要单独暴露给用户调用。

---

## 5. Normalize

### Purpose

把不同 Source Configuration 转换为统一结构。

| Normalize 内容 | 示例 |
|---|---|
| 字段名统一 | `tp`, `tensor_parallel` → `tensor_parallel_size` |
| 数据类型统一 | `"4"` → `4` |
| 默认值补充 | 可选参数默认值 |
| Source metadata | 统一保存为 `candidate_source` |
| 部署类型 | 统一为顶层 `type` |
| topology 参数 | serving / encode / prefill / decode / cache |

---

## 6. Validate

### Purpose

检查 Normalize 后的配置是否可以继续进入 Render。

| Validation | 检查内容 |
|---|---|
| Configuration Validation | 必填字段、类型、范围 |
| Resource Validation | accelerator 数量、显存、CPU、memory、TP × replicas |
| Compatibility Validation | Model / Hardware / Guide / Cache backend / Feature |

### Type-specific Validation

| `type` | 必需配置 |
|---|---|
| `baseline` | serving TP + replicas |
| `pd` | prefill TP/replicas + decode TP/replicas |
| `epd` | encode + prefill + decode |
| `tiered_cache` | serving + cache config |

输出：

```yaml
validation:
  status: valid | valid_with_warnings | invalid
  errors: []
  warnings: []
```

---

## 7. CandidateConfig

### Purpose

Configuration 模块内部统一的标准配置对象。

### Core Fields

| 字段 | 说明 |
|---|---|
| `schema_version` | CandidateConfig schema version |
| `candidate_source` | 配置来源 |
| `type` | 最终部署类型 |
| `target` | model / cluster / guide |
| `serving` | baseline/tiered serving 参数 |
| `encode` | EPD encode 参数 |
| `prefill` | PD/EPD prefill 参数 |
| `decode` | PD/EPD decode 参数 |
| `cache` | tiered cache 参数 |
| `resources` | 资源需求 |
| `performance` | predicted/measured performance |
| `validation` | 校验结果 |

统一部署字段：

```yaml
type: baseline | pd | epd | tiered_cache
```

Candidate Source 与 `type` 分开：

```yaml
candidate_source:
  name: aic

type: pd
```

---

## 8. Render

### Purpose

CandidateConfig 转换为 Deploy 所需的结构化配置。

```text
┌─────────────────────┐
│ CandidateConfig     │
│ type + parameters   │
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│ Select Renderer     │
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│ Select Template     │
│ Guide / Helm / Kust │
└──────────┬──────────┘
           ▼
┌─────────────────────┐
│ Parameter Mapping   │
└──────────┬──────────┘
           ▼
┌──────────────────────────┐
│ Deployable Configuration │
└──────────────────────────┘
```

---

## 9. Deployable Configuration

Deployable Configuration 必须继续保留 `type`：

```yaml
deployable_configuration:
  type: pd
  format: helm
  content:
    ...
```

Deploy 不需要理解 Candidate Source，但需要通过 `type` 判断部署流程：

| `type` | Deploy |
|---|---|
| `baseline` | Baseline deployment |
| `pd` | PD deployment |
| `epd` | EPD deployment |
| `tiered_cache` | Tiered Cache deployment |

---

## 10. Save Configuration File

### Purpose

将 Deployable Configuration 保存成实际配置文件。

```text
┌──────────────────────────┐
│ Deployable Configuration │
└─────────────┬────────────┘
              ▼
┌──────────────────────────┐
│ Serialize / Save / Hash  │
└─────────────┬────────────┘
              ▼
┌──────────────────────────┐
│ Configuration File       │
│ type + file + metadata   │
└──────────────────────────┘
```

---

# 11. API Design

Capability Check 作为 `resolve` 内部步骤，因此 Configuration 对 Prism 暴露 **3 个核心 API**：

| API | Purpose | Input | Backend Process | Output |
|---|---|---|---|---|
| `POST /api/v1/configurations/resolve` | 生成 CandidateConfig | Candidate Source + selected/edited Configuration(s) | AIC Capability Check → Normalize → Validate | CandidateConfig(s) |
| `POST /api/v1/configurations/render` | 生成部署结构 | CandidateConfig | Select Renderer → Template → Mapping | Deployable Configuration |
| `POST /api/v1/configurations/save` | 保存配置文件 | Deployable Configuration | Serialize → Save → Hash | Configuration File |

---

## 11.1 Resolve Configuration

```http
POST /api/v1/configurations/resolve
```

### Request

```yaml
candidate_source:
  name:
  run_id: optional
  result_id: optional

source_configuration:
  input_mode: source_result | form | yaml
  payload:
    ...

target:
  cluster_id: optional
```

### Internal Process

```text
┌──────────────────────┐
│ Resolve Request      │
└───────────┬──────────┘
            ▼
┌──────────────────────┐
│ Extract Model/HW     │
└───────────┬──────────┘
            ▼
┌──────────────────────┐
│ AIC Capability Check │
└───────────┬──────────┘
            ▼
┌──────────────────────┐
│ Normalize            │
└───────────┬──────────┘
            ▼
┌──────────────────────┐
│ Validate             │
└───────────┬──────────┘
            ▼
┌──────────────────────┐
│ CandidateConfig      │
└──────────────────────┘
```

### Response

```yaml
candidate_config:
  type:
  ...

validation:
  status:
  errors:
  warnings:
```

### Example

假设用户在 Prism 中选择：

```text
Candidate Source = PD Search
Selected Config = search-result-001
```

Request:

```json
{
  "candidate_source": {
    "name": "pd_search",
    "run_id": "pd-search-run-101",
    "result_id": "search-result-001"
  },
  "configurations": [
    {
      "configuration_id": "search-result-001",
      "result_id": "search-result-001",
      "input_mode": "source_result",
      "payload": {
      "model": "meta-llama/Llama-3.1-70B-Instruct",
      "hardware": {
        "accelerator_type": "gpu",
        "accelerator_model": "B200",
        "accelerator_count": 8,
        "accelerator_memory_gb": 180
      },
      "prefill": {
        "tp": 4,
        "replicas": 1
      },
      "decode": {
        "tp": 2,
        "replicas": 2
      },
        "max_model_len": 32768
      }
    }
  ],
  "target": {
    "cluster_id": "cluster-prod-01"
  }
}
```

Backend:

```text
┌──────────────────────────┐
│ Extract Model / Hardware │
└────────────┬─────────────┘
             ▼
┌──────────────────────────┐
│ AIC Capability Check     │
│ Llama-3.1-70B × B200     │
└────────────┬─────────────┘
             ▼
┌──────────────────────────┐
│ Normalize                │
│ tp → tensor_parallel_size│
└────────────┬─────────────┘
             ▼
┌──────────────────────────┐
│ Validate                 │
└────────────┬─────────────┘
             ▼
┌──────────────────────────┐
│ CandidateConfig          │
│ type = pd                │
└──────────────────────────┘
```

Response:

```json
{
  "results": [
    {
      "configuration_id": "search-result-001",
      "candidate_config": {
        "schema_version": "1.0",
    "type": "pd",
    "candidate_source": {
      "name": "pd_search",
      "run_id": "pd-search-run-101",
      "result_id": "search-result-001"
    },
    "target": {
      "cluster_id": "cluster-prod-01",
      "model": "meta-llama/Llama-3.1-70B-Instruct"
    },
    "prefill": {
      "tensor_parallel_size": 4,
      "replicas": 1
    },
    "decode": {
      "tensor_parallel_size": 2,
      "replicas": 2
    },
        "serving": {
          "max_model_len": 32768
        }
      },
      "validation": {
        "status": "valid",
        "errors": [],
        "warnings": []
      }
    }
  ]
}
```

---

## 11.2 Render Configuration

```http
POST /api/v1/configurations/render
```

Request:

```yaml
candidate_config:
  type:
  ...

render:
  format:
  guide_ref:
  template_ref:
```

Response:

```yaml
deployable_configuration:
  type:
  format:
  content:

metadata:
  guide_ref:
  template_ref:
  renderer_version:
```

### Example

Request:

```json
{
  "candidate_config": {
    "schema_version": "1.0",
    "type": "pd",
    "candidate_source": {
      "name": "pd_search",
      "run_id": "pd-search-run-101",
      "result_id": "search-result-001"
    },
    "target": {
      "cluster_id": "cluster-prod-01",
      "model": "meta-llama/Llama-3.1-70B-Instruct"
    },
    "prefill": {
      "tensor_parallel_size": 4,
      "replicas": 1
    },
    "decode": {
      "tensor_parallel_size": 2,
      "replicas": 2
    },
    "serving": {
      "max_model_len": 32768
    }
  },
  "render": {
    "format": "helm",
    "guide_ref": "pd-disaggregation",
    "template_ref": "templates/pd"
  }
}
```

Response:

```json
{
  "deployable_configuration": {
    "type": "pd",
    "format": "helm",
    "content": {
      "model": {
        "name": "meta-llama/Llama-3.1-70B-Instruct",
        "maxModelLen": 32768
      },
      "prefill": {
        "replicaCount": 1,
        "tensorParallelSize": 4
      },
      "decode": {
        "replicaCount": 2,
        "tensorParallelSize": 2
      }
    }
  },
  "metadata": {
    "guide_ref": "pd-disaggregation",
    "template_ref": "templates/pd",
    "renderer_version": "1.0"
  }
}
```

---

## 11.3 Save Configuration

```http
POST /api/v1/configurations/save
```

Request:

```yaml
deployable_configuration:
  type:
  format:
  content:

file:
  name: optional
```

Response:

```yaml
configuration_file:
  type:
  file_name:
  format:
  path:
  size:
  sha256:
```

### Example

Request:

```json
{
  "deployable_configuration": {
    "type": "pd",
    "format": "helm",
    "content": {
      "model": {
        "name": "meta-llama/Llama-3.1-70B-Instruct",
        "maxModelLen": 32768
      },
      "prefill": {
        "replicaCount": 1,
        "tensorParallelSize": 4
      },
      "decode": {
        "replicaCount": 2,
        "tensorParallelSize": 2
      }
    }
  },
  "file": {
    "name": "pd-llama3-70b-b200.yaml"
  }
}
```

Response:

```json
{
  "configuration_file": {
    "type": "pd",
    "file_name": "pd-llama3-70b-b200.yaml",
    "format": "helm",
    "path": "/configs/pd-llama3-70b-b200.yaml",
    "size": 1842,
    "sha256": "f71b32d9..."
  }
}
```

最终 Deploy 只需要：

```text
type = pd
        ↓
选择 PD deployment workflow
        ↓
读取 /configs/pd-llama3-70b-b200.yaml
        ↓
执行部署
```

---

# 12. Configuration → Deploy Contract

```text
┌─────────────────────────────┐
│ Configuration File          │
│ type: pd                    │
│ format: helm                │
│ path: ...                   │
│ sha256: ...                 │
└──────────────┬──────────────┘
               ▼
┌─────────────────────────────┐
│ Deploy                      │
│ Read type                   │
│      ↓                      │
│ Select deployment workflow  │
│      ↓                      │
│ Load configuration file     │
│      ↓                      │
│ Execute deployment          │
└─────────────────────────────┘
```

最终边界：

| Configuration 负责 | Deploy 负责 |
|---|---|
| Source config processing | 读取最终 config file |
| Hidden AIC capability check | 根据 `type` 选部署类型 |
| Normalize / Validate | 执行 Helm/Kustomize/Manifest deployment |
| CandidateConfig | Pod/Service/Endpoint lifecycle |
| Render | Runtime validation |
| Save Configuration File | Teardown / Rollback |
