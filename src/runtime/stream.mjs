// Streaming adapter for the runtime.
//
// The provider transport already yields typed events ({text-delta, tool-call, finish}); `runTask`
// consumes a single normalized response. This module is the one missing join: it drains a stream and
// returns exactly the shape `chat()` returns, so the pipeline's loop, permission checks and
// verification are unchanged — only the transport call differs.
//
// Deliberately not a second provider client: it calls `client.stream`, it does not build requests,
// parse SSE, assemble tool arguments or retry. If the transport is wrong, it is wrong once.
//
// An interrupted connection is not swallowed here. The iterator's error propagates, and the caller
// keeps whatever text arrived through `onDelta`; a partial answer is never upgraded to a completion.
export async function collectStream(client, ref, { messages, tools, signal, onDelta } = {}) {
  if (typeof client?.stream !== "function") throw new TypeError("collectStream needs a provider client with stream()");
  let text = "";
  const toolCalls = [];
  let finishReason = null;
  let usage = null;
  for await (const event of client.stream(ref, { messages, tools, signal })) {
    if (event?.type === "text-delta" && event.text) {
      text += event.text;
      onDelta?.(event.text);
    } else if (event?.type === "tool-call") {
      // The transport has already assembled the argument JSON across deltas.
      toolCalls.push({ id: event.id, name: event.name, arguments: event.arguments ?? {} });
    } else if (event?.type === "finish") {
      finishReason = event.reason ?? finishReason;
      usage = event.usage ?? usage;
    }
  }
  return { text, toolCalls, finishReason, usage };
}
