// Legion legacy messages (en) — typed against the zh-cn module.
// The card editor retired with the legacy line; only the settings models-section key remains.
// New agent-library strings live in pages/agents.
import zhLegion from '../../zh-cn/pages/legion';

const legion: typeof zhLegion = {
  toast: {
    savedRestart: 'Saved {slug} — startup snapshot config touched (top-level harness etc.); restart the engine to take full effect'
  }
};

export default legion;
