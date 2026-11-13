# UI Design Handoff

Status: draft / proposed / approved (record actual decisions only)
Project/Phase/Feature: actual IDs and aliases; state when not yet created
PRD, shared specification and visual target: actual paths and versions/hashes
Owner decisions: content/date; unresolved decisions listed separately

## Workflow and Overall Layout

Audience/tasks, screens/navigation, regions/hierarchy, primary/secondary actions,
window/viewports and layout constraints. Establish the overall direction before
refining regions. An ASCII layout is not a verified visual mockup.

## Components and Interaction

| Screen/region | Component/data contract | Trigger | Observable result | Owner/dependency |
| --- | --- | --- | --- | --- |

## State Matrix

| Scenario/state | Condition | Presentation/feedback | Action/recovery | Focus/accessibility |
| --- | --- | --- | --- | --- |

## Visual Specification

Dimensions, responsive constraints, type, spacing, colors, light/dark themes,
English/Chinese, zoom and overflow. Include required token names, exact values
and modes matching tokens.json. Include essential shared rules rather than
relying only on unbound links.

## Visual Targets and Assets

| File/external reference | Purpose/version/hash | Provenance/license | Runtime access | Bound or missing |
| --- | --- | --- | --- | --- |

Markdown links do not publish images/JSON/HTML/Figma automatically. Report missing
visual targets; never claim Runtime saw an asset without an actual access route.

## Implementation and Acceptance

Changed directories, existing components, shared-file ownership, data/permission/IPC
contracts and real DAG dependencies. Scoped functional checks, visual targets and
viewports, keyboard/accessibility checks and owner decisions. Record actual
commands/results/evidence/not_run; design approval is not Feature/Phase acceptance.

## Bindings and Open Work

Managed relative design.md path, Feature binding status and frozen version (state
when unknown), unbound assets/technical docs, open decisions and required access.
Do not recreate an existing Feature.
