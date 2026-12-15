import { JsonStore, issueInviteCode } from "../packages/database/dist/index.js";
import { resolve } from "node:path";

export async function testInvite(storePath) {
  if (!storePath || resolve(storePath) === resolve("data/imagora-store.json"))
    throw new Error("Expected an isolated test store");
  return new JsonStore(resolve(storePath)).update((data) => {
    const admin = data.users.find((user) => user.role === "ADMIN" && user.status === "ACTIVE");
    const { invite, code } = issueInviteCode(admin.id);
    data.inviteCodes.push(invite);
    return code;
  });
}
