## Execution strategy (actual copy; source: {{source}}{{sourceKey}})
{{config}}

## Applicable check policy
- digest: sha256:{{digest}}
- copy: {{copy}}

Run only local checks for this Task: select non-project checks whose requirementRefs contain this Task ID (or are empty), excluding module checks in featureChecks and featureChecksByFeature. Test paths in argv are the confirmed acceptance entry points; create real tests at those paths. Do not bypass checks with empty/skipped tests or by editing check configuration. Core runs Feature checks after all Tasks pass.
