'use strict';

// Logon task entry. Sets a visible console marker, then starts the panel.
// srcds is not started here; the panel's own autostart handles that.
process.env.PANEL_WINDOW = 'visible';
require('../src/index.js').main().catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
