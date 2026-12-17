/**
 * 桌面侧因果帧再导出（实现位于 `@ginko/control-plane`，供 ControlGate 与宿主共用）。
 */
export {
  getCurrentCause,
  newRootCause,
  runCapabilityFrame,
  runSystemEventFrame,
  setCauseAuditId,
  setCauseDecisionId,
} from '@ginko/control-plane'
