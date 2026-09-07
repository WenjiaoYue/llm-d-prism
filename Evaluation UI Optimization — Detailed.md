# Evaluation V4 — Final UI Redesign Specification

> This document defines the revised Evaluation UX after consolidating the latest design decisions.
>
> Core principles:
> 1. Keep the full advanced configuration capability.
> 2. Do not introduce a separate Compare workflow.
> 3. Finish all experiment design before deployment starts.
> 4. Keep Primary Guide single-select.
> 5. Move shared Task-level context to Step 1.
> 6. Keep configuration variables in Step 2.
> 7. Keep Benchmark conditions in Step 3.
> 8. Remove large repeated Summary blocks from Steps 1–3.
> 9. Use only a lightweight sticky action/status bar during creation.
> 10. Put the complete summary in Review and Task Overview.

---

# 1. Final product lifecycle

```text
Evaluation
  ↓
New Task
  ↓
1. Evaluation Setup
  ↓
2. Configurations
  ↓
3. Benchmark
  ↓
4. Review
  ↓
Start Evaluation
  ↓
Prepare
  ↓
Deploy
  ↓
Validate
  ↓
Benchmark
  ↓
Collect
  ↓
Analyze
  ↓
Results
```

The user should never experience:

```text
Configure
→ Deploy
→ return to Benchmark
→ decide Compare
```

All Configuration and Benchmark decisions are frozen before `Start Evaluation`.

---

# 2. Core information model

## 2.1 Task-level shared context

Shared by all configurations:

```text
Cluster
Model
Runtime
Primary Guide
Evaluation Goal
```

Configured in Step 1 — Evaluation Setup.

## 2.2 Configuration-level variables

May differ between Config A/B/C:

```text
Replicas
TP
Runtime Image
Max Model Length
Max Concurrent Sequences
Device Memory Utilization
Max Batched Tokens
Block Size
CPU Cache Size
Cache Backend
P/D Topology
Calibration
Guide-specific tuning
Custom Runtime Args
```

Configured in Step 2 — Configurations.

## 2.3 Benchmark-level conditions

```text
Tests
Workload
ISL
OSL
Prefix Groups
Requests / Group
Rate
Concurrency
Duration
Warmup
Seed
Repeats
SLO
Execution Mode
```

Configured in Step 3 — Benchmark.

---

# 3. New Task stepper

Use:

```text
New Benchmark Task

Evaluation Setup   Configurations   Benchmark   Review
      ●                  ○              ○          ○
```

Do not use:

```text
Choose Evaluation
Candidate Configuration
Benchmark Plan
Review & Create
```

---

# 4. Remove large Summary blocks from Steps 1–3

Do not show dedicated:

```text
Evaluation Summary
Task Summary
Benchmark Summary
```

panels at the bottom/right of every creation step.

They repeat information already visible and consume space.

Instead, use a lightweight sticky status/action bar.

Only show:
- derived information;
- actionable information;
- validity;
- issue count;
- run count;
- execution mode;
- unsaved state.

Complete summaries belong only in:

```text
Review
Task Overview
```

---

# 5. Step 1 — Evaluation Setup

Purpose:

> Define the shared context and primary evaluation target.

Sections:

```text
Environment
Model & Runtime
Primary Guide
Evaluation Goal
```

No large summary panel.

---

# 6. Environment

Cluster is configured elsewhere and remains read-only here.

```text
Environment
────────────────────────────────

Cluster
intel-b60-cluster

Accelerators
8 × Intel B60

Available
8

Monitoring
Prometheus Connected ✓

[View Cluster]
```

Cluster remains Task-level and cannot be overridden per configuration.

---

# 7. Model & Runtime

Move these from Configuration into Step 1.

```text
Model & Runtime
────────────────────────────────

Model
[ Qwen/Qwen3-32B                    ▾ ]

Model Source
Hugging Face

Runtime
● vLLM
○ SGLang
```

Model and Runtime are shared by default across configurations.

---

# 8. Primary Guide remains single-select

Use:

```text
Primary Guide
```

Example:

```text
Primary Guide
────────────────────────────────

○ Optimized Baseline
● Precise Prefix Routing
○ Tiered Prefix Cache
○ P/D Disaggregation
```

Other Guides can be added later as comparison configurations.

---

# 9. Guide card design

Each Guide card shows:

```text
Guide Name
Short purpose
Compatibility state
```

Example:

```text
Precise Prefix Routing

Precise KV-state-aware request routing.

Compatible ✓
```

Warning:

```text
P/D Disaggregation

Supported with limitation
RDMA unavailable; TCP transfer will be used.
```

Unavailable:

```text
Tiered Prefix Cache

Unavailable
Required runtime capability missing.
```

---

# 10. Evaluation Goal remains directly selectable

Example Precise:

```text
Evaluation Goal
────────────────────────────────

● Full Precise-routing Evaluation
  Recommended

  Compare:
  RR → Approx → Precise

  Includes:
  Shared Prefix Saturation
  Low-Reuse Control


○ Guide Reproduction

  Reproduce the upstream Guide workload


○ Precise Value Isolation

  Approximate routing
  vs
  Precise routing
```

Goal determines:
- required Reference;
- recommended tests;
- required evidence;
- validity rules.

---

# 11. Step 1 bottom bar

No large summary.

Valid state:

```text
────────────────────────────────────────────────────────

Ready to configure serving setups

[Save Draft]                     [Continue to Configurations]
```

Invalid state:

```text
────────────────────────────────────────────────────────

Model and Primary Guide are required

[Save Draft]                     [Continue]
                                   Disabled
```

---

# 12. Step 2 — Configurations

Purpose:

> Define every user configuration that will be evaluated.

At the top, show a compact shared-context strip only:

```text
Shared Context

Cluster: B60 × 8
Model: Qwen3-32B
Runtime: vLLM
```

No full Step 1 repetition.

---

# 13. Configuration Set is the main object

Page title:

```text
Configurations
```

Subtitle:

```text
Choose and configure all serving setups that will be evaluated in this task.
```

Main layout:

```text
[A Primary]
[B Comparison]
[C Comparison]
[+ Add Configuration]
```

---

# 14. Primary Configuration is created automatically

If Step 1 selects:

```text
Primary Guide = Precise Prefix
```

Step 2 automatically begins with:

```text
A · Precise Prefix
PRIMARY
```

It inherits:

```text
Cluster
Model
Runtime
Guide
```

from Task context.

---

# 15. Configuration Card

Example Precise:

```text
┌───────────────────────────────┐
│ A · Precise Prefix            │
│                               │
│ PRIMARY                       │
│ GUIDE DEFAULT                 │
│                               │
│ Compute                       │
│ 8 replicas · TP2             │
│                               │
│ GPU                           │
│ 16                           │
│                               │
│ Block Size                    │
│ 64                           │
│                               │
│ Calibration                   │
│ Live                         │
│                               │
│ ✓ Valid                       │
│                               │
│ [Edit]                    ... │
└───────────────────────────────┘
```

Do not repeat Model and Runtime in every card.

---

# 16. Configuration Card badges

Role:

```text
PRIMARY
COMPARISON
```

Source:

```text
GUIDE DEFAULT
CLONED
SAVED
CUSTOM
```

Modified state:

```text
3 OVERRIDES
```

Recommended becomes a badge/property, not a separate page section.

---

# 17. Remove duplicate Configuration-page sections

Remove independent UI blocks for:

```text
Recommended Configuration
User Recommended
Add Other Guide
Use Saved Configuration
Create Configuration
Configuration placeholder
large References area
Task Summary
```

Their functions are consolidated into Configuration Set + Add Configuration.

---

# 18. Single Add entry

Use exactly one add entry:

```text
┌ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┐
│                           │
│            +              │
│                           │
│   Add Configuration       │
│                           │
│ Compare another setup     │
│ or another Guide          │
│                           │
└ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┘
```

This replaces:

```text
Add Guide
Use Saved Configuration
Create Configuration
```

---

# 19. Add Configuration dialog

First choose Guide:

```text
Guide
────────────────────

● Same as Primary
○ Optimized Baseline
○ Precise Prefix
○ Tiered Prefix
○ P/D Disaggregation
```

Then choose source:

```text
Configuration Source
────────────────────

● Clone current configuration
○ Use saved configuration
○ Create new configuration
```

---

# 20. Same Guide default behavior

For same-Guide comparisons, default to:

```text
Clone current configuration
```

Example:

```text
A
CPU Cache 20 GiB

Clone → B

B
CPU Cache 20 GiB
```

Then the user changes:

```text
20 → 100 GiB
```

---

# 21. Use Saved Configuration

When selected:

```text
Saved Configurations
────────────────────

Search...

precise-h100-qwen32
Precise Prefix
8 × TP2
✓ Compatible

[Select]
```

Compatibility must be validated against current Task context.

---

# 22. Create New Configuration

Selecting:

```text
Create new configuration
```

opens the Advanced Configuration Editor inside the current Task flow.

Breadcrumb:

```text
New Task
> Configurations
> Configuration B
```

Do not navigate to a disconnected Configuration product experience.

---

# 23. Cross-Guide Add

Example:

```text
Primary
Precise

Add
Optimized
```

Automatically reuse Task-level:

```text
Cluster
Model
Runtime
```

Optionally reuse compatible values such as Replicas/TP, but never silently copy incompatible Guide-specific settings.

---

# 24. Per-configuration override of shared Model/Runtime

Default:

```text
Shared Model
Shared Runtime
```

Optional advanced control:

```text
Allow per-configuration override
```

When enabled:

```text
⚠ This may reduce comparison validity.
```

Cluster cannot be overridden.

---

# 25. Advanced Configuration Editor

The editor keeps all advanced fields.

Structure:

```text
┌──────────────┬────────────────────────────┐
│ Sections     │ Editor                     │
│              │                            │
│ Compute      │                            │
│ Runtime      │                            │
│ Guide Config │                            │
│ Calibration  │                            │
│ Advanced     │                            │
│ YAML         │                            │
└──────────────┴────────────────────────────┘
```

No separate large right-side Summary is required.

Critical derived state stays inline.

---

# 26. Inline derived state

Compute:

```text
Replicas
8

Tensor Parallel
2

GPU Requirement
16

Available
16

✓ Fits cluster
```

P/D:

```text
Prefill
8 × TP1 = 8 GPU

Decode
2 × TP4 = 8 GPU

Total
16 / 16
```

Tiered:

```text
CPU Cache
100 GiB

Host RAM
256 GiB

Estimated Remaining
124 GiB
```

---

# 27. Inline validation

Validation happens immediately.

Field:

```text
✓ valid
```

Section:

```text
✓ complete
```

Configuration card:

```text
✓ Valid
```

Error:

```text
✕ Requires 20 GPUs
Available: 16
```

---

# 28. Changed-from-default

Show:

```text
3 Overrides
```

Click:

```text
TP
2 → 4

Block Size
64 → 128

Memory Utilization
0.90 → 0.92
```

---

# 29. Generated YAML

Keep as a Configuration section:

```text
Generated YAML
```

Views:

```text
Resolved
YAML
Diff
```

Example:

```diff
- tensorParallelSize: 2
+ tensorParallelSize: 4
```

---

# 30. Multiple Configuration Diff

When multiple configs exist, show below the card set:

```text
Configuration Differences
```

Same Guide:

```text
Parameter         A        B

TP                2        4
Block Size        64       128
```

Shared:

```text
21 shared settings
```

---

# 31. Cross-Guide Diff

Example:

```text
Parameter           Precise        Optimized

Guide               Precise        Optimized
Cache Knowledge     Precise KV     Approximate
KV Events           Enabled        —
Replicas             8              8
TP                   2              2
GPU                  16             16
```

---

# 32. Automatic Reference

Do not show References as a large configuration collection.

Use a lightweight block:

```text
Automatic Reference
────────────────────────────────

Kubernetes RR

Required by Full Precise Evaluation.
Generated automatically from Configuration A.

[View Details]
```

The user does not edit required References.

---

# 33. Reference Details

Drawer:

```text
Reference
Kubernetes RR

Derived from
Configuration A

Same:
Model
Runtime
Replicas
TP
GPU Budget

Changed:
Routing → Kubernetes RR
```

---

# 34. Step 2 bottom bar

No Task Summary panel.

Valid:

```text
────────────────────────────────────────────────────────

2 configurations · 1 automatic reference · All valid

[Back]             [Save Draft]       [Continue to Benchmark]
```

Invalid:

```text
────────────────────────────────────────────────────────

⚠ 2 configuration issues must be resolved      [View Issues]

[Back]             [Save Draft]       [Continue]
                                         Disabled
```

---

# 35. Step 3 — Benchmark

Purpose:

> Define how all configurations will be tested.

At the top, show a compact strip:

```text
Configurations Under Test

A Precise
B Optimized
Reference RR
```

---

# 36. Benchmark sections

Use:

```text
Tests
Workload
Load
Execution
SLO
Advanced
```

No large Benchmark Summary card.

---

# 37. Tests

Example:

```text
Tests
────────────────────────────────

☑ Shared Prefix Saturation      Required
☑ Low-Reuse Control             Recommended
☐ Capacity Sweep                Optional
```

---

# 38. Workload

Example:

```text
Shared Prefix Workload
────────────────────────────────

Prefix Groups
150

Requests / Group
5

Shared Prefix Length
6000

Question Length
1200

Output Length
1000
```

All advanced workload controls remain available.

---

# 39. Load

Editable table:

```text
Rate        Duration

3           60 s
10          60 s
20          60 s
30          60 s
40          60 s
49          60 s
55          60 s
60          60 s
```

Actions:

```text
+ Add Stage
Duplicate
Delete
Sort
```

---

# 40. P/D Matrix

Example:

```text
ISL      OSL      Concurrency      Requests

200      200      1                ...
2000     200      16               ...
5000     250      45               ...
10000    1000     ...              ...
```

---

# 41. Execution Mode

```text
Execution Mode
────────────────────────────────

● Sequential
○ Parallel
```

Sequential is default.

Parallel is enabled only when capacity/isolation permits it.

---

# 42. Apply Benchmark To

```text
Apply to
────────────────

✓ Config A
✓ Config B
✓ Reference RR
```

For normal comparisons this stays locked to all comparable variants.

---

# 43. Guide-specific validation

Separate from common benchmark:

```text
Guide Validation
────────────────────────────────

Precise
KV Events / Index / Cached Prompt

Optimized
Routing Locality / Token Load
```

These support causal evidence, not universal performance comparison.

---

# 44. Step 3 bottom bar

Keep only derived/actionable information.

```text
────────────────────────────────────────────────────────

3 configurations · 2 tests · 6 benchmark runs · Sequential

[Back]             [Save Draft]       [Continue to Review]
```

Invalid:

```text
────────────────────────────────────────────────────────

⚠ Benchmark Plan has 1 invalid load stage         [View Issue]

[Back]             [Save Draft]       [Continue]
                                         Disabled
```

---

# 45. Step 4 — Review

This is the only creation step with a complete Summary.

Purpose:

> Show the entire Evaluation Plan before execution.

---

# 46. Review structure

```text
Evaluation
Shared Context
Configurations
Configuration Differences
References
Benchmark
Run Matrix
Validation
Generated Artifacts
```

---

# 47. Evaluation

```text
Primary Guide
Precise Prefix

Goal
Full Precise-routing Evaluation
```

---

# 48. Shared Context

```text
Cluster
B60 × 8

Model
Qwen3-32B

Runtime
vLLM
```

---

# 49. Configurations

```text
A · Precise
8 × TP2

B · Optimized
8 × TP2
```

---

# 50. Configuration Difference

```text
                   A              B

Guide              Precise        Optimized
Cache Knowledge    Precise KV     Approx
KV Events          Enabled        —
GPU                16             16
```

---

# 51. Reference

```text
Kubernetes RR
Auto-generated
Required
```

---

# 52. Benchmark

```text
Tests
Shared Prefix Saturation
Low-Reuse Control

Load
3 → 60 req/s

Execution
Sequential
```

---

# 53. Run Matrix

```text
1  Precise / Shared Prefix
2  Precise / Low Reuse
3  Optimized / Shared Prefix
4  Optimized / Low Reuse
5  RR / Shared Prefix
6  RR / Low Reuse
```

---

# 54. Comparison Validity

```text
Same Cluster       ✓
Same Model         ✓
Same Runtime       ✓
Same GPU Budget    ✓
Same Workload      ✓
Same Load          ✓

Comparable         ✓
```

---

# 55. Validation

```text
Configuration A    ✓
Configuration B    ✓
Reference          ✓
Benchmark          ✓
Monitoring         ✓
Generated YAML     ✓
```

---

# 56. Generated Artifacts

```text
Configuration A
✓ Valid YAML

Configuration B
✓ Valid YAML

Reference
✓ Valid
```

Buttons:

```text
View YAML
Download Plan
```

---

# 57. Review bottom bar

```text
────────────────────────────────────────────────────────

Ready to run · 6 benchmark runs

[Back]             [Save Draft]        [Start Evaluation]
```

---

# 58. Start Evaluation

After pressing Start, freeze:

```text
Shared Context
Configurations
References
Benchmark Plan
Comparison Policy
```

Then execution begins.

---

# 59. Run lifecycle

```text
Prepare
  ↓
Deploy
  ↓
Validate
  ↓
Warmup
  ↓
Benchmark
  ↓
Collect
  ↓
Analyze
```

Do not send the user back to Configurations or Benchmark selection.

---

# 60. Run page

Top:

```text
Prepare    Deploy    Validate    Benchmark    Analyze
   ✓          ✓          ✓            ●            ○
```

Queue:

```text
1 Precise / Shared Prefix       Completed
2 Precise / Low Reuse           Completed
3 Optimized / Shared Prefix     Running
4 Optimized / Low Reuse         Waiting
5 RR / Shared Prefix            Waiting
6 RR / Low Reuse                Waiting
```

---

# 61. Run controls

Keep:

```text
Pause
Resume
Stop
Retry
Clean
```

Per deployment:

```text
View Pods
View Logs
View YAML
Retry Deployment
```

---

# 62. Task Detail

After creation:

```text
Overview
Configuration
Benchmark
Run
Results
Report
```

---

# 63. Overview

This is one of the two places where a full Summary is useful.

It should answer:

```text
What is this Task?
What is its current state?
What is the headline result?
```

---

# 64. Configuration tab

Read-only snapshot after Run starts.

Contains:

```text
Shared Context
Config A/B/C
Reference
Config Diff
YAML
Validation
```

Modify through:

```text
Clone Task
```

not in place.

---

# 65. Benchmark tab

Read-only current plan:

```text
Tests
Workload
Load
Execution
SLO
Run Matrix
```

---

# 66. Run tab

Contains:

```text
Progress
Deployments
Validation
Execution Queue
Logs
Retry / Pause / Resume / Stop / Clean
```

---

# 67. Results

Keep advanced result navigation:

```text
Overview
Performance
Comparison
System
Diagnosis
```

Do not over-simplify expert analysis.

---

# 68. Results Comparison

Comparison analyzes already-defined configurations.

Structure:

```text
1. Configuration Difference
2. Performance Difference
3. Mechanism Difference
```

---

# 69. Same-Guide result example

```text
Configuration Change

CPU Cache
20 GiB → 100 GiB

Performance

Stable QPS
+21%

TTFT P99
-18%

Resource

Host RAM
+80 GiB
```

---

# 70. Cross-Guide result example

```text
Configuration Change

Cache Knowledge
Approximate → Precise

Performance

Stable QPS
44 → 52

TTFT P99
1.7 s → 0.6 s

Mechanism

Cached Prompt Work
↑

Recomputed Prefill
↓
```

---

# 71. Which Summary surfaces remain

Keep full Summary only in:

```text
Review
Task Overview
```

Use only compact status footers in:

```text
Step 1
Step 2
Step 3
```

Do not create large:

```text
Evaluation Summary
Task Summary
Benchmark Summary
```

cards.

---

# 72. Footer content rules

A footer may display:

```text
validation state
derived run count
number of configurations
number of issues
execution mode
unsaved change count
```

Do not repeat:

```text
Model
Runtime
Guide
Goal
Config names
Reference names
```

if plainly visible on the page.

---

# 73. Main field migration

Move from Configuration to Step 1:

```text
Model
Model Source
Runtime
```

Keep Cluster as read-only Step 1 context.

Keep in Configuration:

```text
Runtime Image
Replicas
TP
Max Model Length
Max Sequences
Memory Utilization
Block Size
Max Batched Tokens
Cache settings
P/D settings
Calibration
Custom Runtime Args
```

---

# 74. Why TP stays in Configuration

TP may itself be part of the comparison:

```text
TP2
vs
TP4
```

Therefore it must not move into Task-level shared context.

Same rule for:

```text
Replicas
Cache Size
P/D topology
Block Size
Calibration
Runtime tuning
```

---

# 75. UI decision rule

Ask:

> Can Config A and Config B reasonably differ on this field?

If yes:

```text
Configurations
```

If no and it defines the common environment:

```text
Evaluation Setup
```

If it defines how configs are tested:

```text
Benchmark
```

---

# 76. Final visual hierarchy

## Step 1

```text
Evaluation Setup

Environment
Model & Runtime
Primary Guide
Evaluation Goal

──────── compact bottom bar
```

## Step 2

```text
Configurations

Shared Context strip

[A]
[B]
[+ Add Configuration]

Configuration Differences
Automatic Reference

──────── compact bottom bar
```

## Step 3

```text
Benchmark

Configurations Under Test strip

Tests
Workload
Load
Execution
SLO

──────── compact bottom bar
```

## Step 4

```text
Review

Full Evaluation Summary
Config Diff
Reference
Benchmark
Run Matrix
Validity
Artifacts

──────── Start Evaluation
```

---

# 77. Remove these UI elements

The redesigned flow should no longer contain separate blocks/buttons named:

```text
User Recommended
Recommended Configuration section
Add Other Guide
Use Saved Configuration button
Create Configuration button
Configuration placeholder
large Task Summary
large Benchmark Summary
large Evaluation Summary
```

Their functions are consolidated.

---

# 78. Consolidation map

```text
Recommended Configuration
→ Primary Configuration badge/source

User Recommended
→ remove; use source/override state

Add Other Guide
→ Add Configuration → choose Guide

Use Saved Configuration
→ Add Configuration → Saved

Create Configuration
→ Add Configuration → New

References
→ lightweight Automatic Reference

Summary cards
→ Review + compact sticky footer
```

---

# 79. Final user path

```text
Evaluation
  ↓
New Task
  ↓
Evaluation Setup
Cluster
Model
Runtime
Primary Guide
Goal
  ↓
Configurations
A
B
C
Reference
  ↓
Benchmark
Tests
Workload
Load
Execution
  ↓
Review
Diff
Validity
Run Matrix
  ↓
Start Evaluation
  ↓
Deploy
Validate
Benchmark
Analyze
  ↓
Results
```

---

# 80. Final success criteria

The creation flow is successful when:

### Step 1
The user understands:
- where the Task runs;
- which model;
- which runtime;
- which primary optimization;
- what the evaluation goal is.

### Step 2
The user understands:
- which configurations will run;
- which is Primary;
- how to add another;
- what differs;
- whether they are valid.

### Step 3
The user understands:
- what workload will test them;
- what load stages will run;
- how many runs will execute;
- whether execution is Sequential/Parallel.

### Review
The user understands:
- exactly what happens after Start.

### Run
The user understands:
- what is running;
- what is waiting;
- what failed.

### Results
The user understands:
- what changed;
- what performance changed;
- why.

---

# 81. Final design principle

Do not reduce advanced functionality.

Reduce:

```text
duplicate entry points
duplicate summaries
repeated fields
unclear ownership of parameters
back-and-forth navigation
late validation
```

while preserving:

```text
full Guide choice
full Goal choice
full advanced configuration
saved configurations
multi-config comparison
cross-Guide comparison
full Benchmark control
YAML
deployment diagnostics
system metrics
diagnosis
reports
```

The final creation flow should feel like one coherent experiment-design workspace, not a collection of loosely connected configuration, deployment, benchmark, and comparison pages.
