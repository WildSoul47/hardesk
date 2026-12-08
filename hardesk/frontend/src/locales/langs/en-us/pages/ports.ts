// Ports page messages (en) — typed against the zh-cn module.
import zhPorts from '../../zh-cn/pages/ports';

const ports: typeof zhPorts = {
  title: 'Live Ports',
  refresh: 'Refresh',
  registryTitle: 'Port Registry',
  clsHardesk: '◆ hardesk',
  clsClaimed: '◀ claimed',
  clsForbidden: '⛔ system — do not touch',
  clsSystem: '· system',
  clsOther: 'other',
  headHardesk: '◆ hardesk {n}',
  headClaimed: '◀ claimed {n}',
  headOther: 'other {n}',
  colPort: 'Port',
  colCls: 'Class',
  colOwner: 'Owner',
  colPid: 'PID',
  colProcess: 'Process',
  colCmd: 'Command line'
};

export default ports;
