// The crew's messages. Kest asks Cedar whether Workload::"<principal>" may execute on
// Resource::"<recipient>"; the context carries the lineage's taints and trust score.
permit (principal, action, resource);

// Reading the web once brings the run's trust down to 10 of 100, and again to 1: past that,
// the lead may not hand the operator any more work.
forbid (principal, action, resource == Resource::"operator")
when { context.taints.contains("internet") && context.trust_score < 10 };
