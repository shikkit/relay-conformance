import { RelayFailure, type CheckDefinition } from "./list.ts";
import { chatBody, describeResponse, makeToken, registerReply } from "./common.ts";

export const endpointChat: CheckDefinition = {
  id: "endpoint.chat",
  title: "The endpoint answers a chat request at the declared base path",
  contract: "wire.relay",
  version: "1.10.1",
  section: "1",
  levels: ["full"],
  stage: "first",
  async run(ctx) {
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { max_tokens: 1 }), {
      token,
      user: ctx.user,
    });
    if (res.status !== 200) {
      throw new RelayFailure("200 from POST {base}/chat/completions", describeResponse(res));
    }
    if (ctx.fake.getCall(behavior.marker) === undefined) {
      throw new RelayFailure(
        "the provider receives the request",
        "no provider call carried the marker",
      );
    }
    return { result: "passed" };
  },
};
