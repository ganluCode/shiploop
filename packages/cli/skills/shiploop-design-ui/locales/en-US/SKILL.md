---
name: shiploop-design-ui
description: Use when creating or revising UI visual targets, layouts, interaction states, design tokens, visual assets or coding handoffs for a ShipLoop project. Use the technical design workflow for architecture.
---

# ShipLoop UI Design

Use the current conversation model. Establish the overall layout and navigation first, then refine individual regions, components and states. Reuse confirmed directions; ask only about missing decisions that affect the outcome. A design request does not authorize coding, additional model calls, publication or business approval.

## Location and Inputs

- Read AGENTS.md, existing UI/architecture conventions, the relevant PRD and actual screens. Keep visual/interaction design distinct from technical design; reference shared contracts rather than redefining them.
- Query `shiploop project documents --project "$PROJECT_ID" --json`. Write new designs directly into its workingDirectory, outside the source repository and Feature worktrees. Do not create branches/worktrees for design work.
- Feature location: `phases/p01/ui/f08/`; shared system: `ui/design-system/`. These are aliases, not business IDs. Query existing Features before creating any.
- Deliver design.md and tokens.json, with assets/ and prototype/ only when needed. Do not create empty directories or fabricate assets. Figma is optional.

## Design in Layers

1. Establish audience, workflows, screens, platform, window/viewports, existing components and open decisions.
2. Define shell, navigation, content regions and primary/secondary actions. Provide a reviewable layout or visual target using actual screenshots, design tools or available image/prototype capabilities. If only Markdown exists, report the absent visual target rather than claiming visual verification.
3. Refine each region within the confirmed/authorized direction: dimensions and constraints, component semantics, copy, colors/type/spacing, light/dark themes and English/Chinese behavior. Reuse the existing design system.
4. Specify relevant default/loading/empty/error/disabled/success, concurrency and offline states, triggers, feedback, recovery, focus/keyboard behavior, accessibility and overflow/resizing.
5. Assemble [the handoff](design-template.md) with visual targets, assets, component/data contracts, changed directories, shared ownership, acceptance and open decisions. Adapt the [token example](tokens.json) to the confirmed direction; it is not an approved brand scheme.

## Runtime Handoff

- Bind Markdown explicitly with `feature create --design phases/p01/ui/f08/design.md` alongside the PRD for new Features. For an existing Feature, inspect its bindings and supported update command; do not recreate it or edit SQLite.
- Planner freezes bound Markdown versions/hashes for read_project_document. Links are not recursive publication or binding: tokens.json, images, prototypes and shared specifications are not automatically included.
- Keep design.md self-contained for required layouts, interaction/state rules and exact token values. Record source paths/versions and reconcile the values with tokens.json. Include essential confirmed technical contracts when needed; a technical-design link alone does not make that document available to Runtime.
- Images, JSON, HTML and Figma links stored here remain editable design material, not automatically published/bound/Runtime-readable Artifacts. The frozen document tool returns text. Do not claim the model viewed images or Figma. State the actual visual-reading/integration route; report the gap when unavailable.
- document write imports existing Markdown, not binary assets. Back up unpublished drafts/assets separately. Never modify immutable Artifacts directly.

## Verify and Report

Check scope, actual paths/links, valid token JSON, asset provenance/license, visual target versions and viewport/state coverage. Record functional checks, visual comparison and owner decisions separately. Mark ungenerated/unshown/unchecked work not_run; never fabricate approvals, screenshots, Figma IDs or acceptance.

Report saved paths, design status, bound/unbound files, visual access gaps and next steps. Design delivery does not automatically start Planner/Run, commit or push. Use [ShipLoop operations](../shiploop/SKILL.md) for formal state changes.
