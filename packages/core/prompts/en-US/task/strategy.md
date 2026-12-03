## Execution strategy (actual copy; source: {{source}}{{sourceKey}})
{{config}}

## Applicable check policy
- digest: sha256:{{digest}}
- copy: {{copy}}
- frozen local checks and exact targets:
{{checks}}

Run only local checks for this Task. The paths and commands above are the frozen acceptance entry points: before coding, verify every target file exists; if one is missing, create a real test for this Task under TDD or repair the Task's test wiring before implementing the feature. Do not use empty tests, skipped tests, temporary files, or change check configuration to bypass acceptance. Core runs Feature checks after all Tasks pass.


## Work outcome
Before ending Work, call report_work_outcome when available: ready_for_verification submits completed changes to independent Core checks; blocked declares a prerequisite gap with stable reason and dependency identifiers; failed reports an unsuccessful attempt. Normal process completion never means acceptance passed. During rework take a concrete corrective action based on prior evidence, or report the unresolved dependency instead of repeating read-only investigation and claiming completion.
