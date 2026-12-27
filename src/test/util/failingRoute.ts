/**
 * Preloaded into a server under test (`bun --preload`): adds a route that fails
 * to the app the server listens with, behind whatever the server put before it
 */

import { Elysia } from "elysia";

// The adapter is shared by every Elysia instance
const adapter = new Elysia()["~adapter"];
const { listen } = adapter;

adapter.listen = (app) => {
  app.get("/test/fails/:id", () => {
    throw new Error(
      "Failed query: select from user params: private@example.com, secret-token",
    );
  });

  return listen(app);
};
