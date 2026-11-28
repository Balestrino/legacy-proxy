import http from "node:http";
import { expect, it } from "vitest";
import { CardDavClient } from "../../src/carddav/client.js";

it("rejects a client-selected URL before sending CardDAV credentials outside the provider", async () => {
  const client = new CardDavClient({ host: "dav.example.invalid", port: 443, secure: true, creds: { mech: "PLAIN", username: "fake@example.invalid", password: "synthetic" } });
  await expect(client.deleteResource("http://127.0.0.1:12345/foreign")).rejects.toThrow("outside the configured server");
});

it("rejects a discovery redirect to another origin", async () => {
  const server = http.createServer((_req, res) => { res.writeHead(302, { Location: "https://foreign.example.invalid/" }); res.end(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const client = new CardDavClient({ host: "127.0.0.1", port, secure: false, creds: { mech: "PLAIN", username: "fake@example.invalid", password: "synthetic" } });
    await expect(client.discoverPrincipal()).rejects.toThrow("outside the configured server");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
