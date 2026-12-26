/**
 * Starts the real gateway in this process and prints every route it has, as one line of JSON.
 * It also asks the assistant once without saying who is asking. Run by staff-access.test.js.
 */
const { app, handleMessage } = await import('../../src/index.js');

const routes = [];
const hidden = [];
for (const layer of app._router.stack) {
  if (layer.route) {
    for (const method of Object.keys(layer.route.methods)) routes.push(`${method.toUpperCase()} ${layer.route.path}`);
  } else if (layer.handle.stack) {
    hidden.push(String(layer.regexp)); // a router inside the app would keep its routes out of this list
  }
}
await handleMessage('nobody-said-who', 'hello');
process.stdout.write(`\nROUTES ${JSON.stringify({ routes, hidden })}\n`, () => process.exit(0));
