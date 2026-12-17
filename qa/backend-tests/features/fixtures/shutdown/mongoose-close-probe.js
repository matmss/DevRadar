// Preloaded (`node -r`) into the backend processes graceful-shutdown.feature spawns: prints one
// line when the backend's mongoose connection closes, so a scenario can tell that the shutdown
// closed it (step 8) before the process exited (after the exit the OS closes the sockets anyway).
// It requires the backend's own mongoose (the same module index.js gets) and changes nothing else.
// Kept outside features/support/ so that Cucumber does not load it.
const path = require('path');

const mongoose = require(path.resolve(__dirname, '../../../../../dev/backend/node_modules/mongoose'));

mongoose.connection.on('close', () => {
  console.log('[probe] mongoose connection closed');
});
