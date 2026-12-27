export {
  summarize,
  renderHuman,
  type Edit,
  type Finding,
  type FindingFix,
  type FindingLocation,
  type Severity,
  type Tier,
  type UpgradeReport,
} from "./report.ts";
export {
  runUpgradeCli,
  type LoadedProject,
  type ProjectRule,
  type Rule,
  type RuleContext,
  type RunUpgradeCliOptions,
  type SourceRule,
  type SourceRuleContext,
  type UpgradePlugin,
} from "./plugin.ts";
