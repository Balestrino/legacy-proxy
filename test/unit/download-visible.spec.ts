// A message that arrived after a connection selected its folder is not visible
// to that connection's first FETCH: the answer is empty and the connection only
// learns that the folder grew. The download of an attachment opened right after
// the message arrived was answered 404 for that reason.

import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { downloadWhenVisible } from "../../src/imap/download.js";

function fakeClient(answers: Array<Record<string, unknown>>) {
  const calls: string[] = [];
  const client = {
    download: async (range: string, part: string | undefined, options: { uid: boolean }) => {
      calls.push(`download ${range} ${part ?? "-"} uid=${options.uid}`);
      return answers.shift() ?? {};
    },
    noop: async () => { calls.push("noop"); },
  };
  return { client: client as unknown as Parameters<typeof downloadWhenVisible>[0], calls };
}
const part = () => ({ content: Readable.from(["bytes"]), meta: { contentType: "image/png" } });

describe("downloadWhenVisible", () => {
  it("asks once when the message is there", async () => {
    const answer = part();
    const { client, calls } = fakeClient([answer]);
    expect(await downloadWhenVisible(client, 41, "2")).toBe(answer);
    expect(calls).toEqual(["download 41 2 uid=true"]);
  });

  it("brings the folder up to date and asks again when the first answer is empty", async () => {
    const answer = part();
    const { client, calls } = fakeClient([{}, answer]);
    expect(await downloadWhenVisible(client, 42, undefined)).toBe(answer);
    expect(calls).toEqual(["download 42 - uid=true", "noop", "download 42 - uid=true"]);
  });

  it("gives up after the second empty answer", async () => {
    const { client, calls } = fakeClient([{}, {}]);
    expect(await downloadWhenVisible(client, 43, "1.2")).toBeNull();
    expect(calls).toEqual(["download 43 1.2 uid=true", "noop", "download 43 1.2 uid=true"]);
  });
});
