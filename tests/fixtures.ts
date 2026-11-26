/**
 * Shared test fixtures: synthetic logprob responses and a mock client.
 * No test in this suite performs a live model call.
 */
import type { LLMClient, ModelResponse } from "../src/verifier.js";

export function lp(token: string, p: number): [string, number] {
  return [token, Math.log(p)];
}

/** Response where A is scored high (A=0.9) and B lower (B=0.8 at value 19). */
export function fakeResponse(): ModelResponse {
  return {
    text: "<score_A>A</score_A><score_B>B</score_B>",
    tokens: ["<score_A>", "A", "</score_A>", "<score_B>", "B", "</score_B>"],
    positionLogprobs: [
      [],
      [lp("A", 0.9), lp("B", 0.1)],
      [],
      [],
      [lp("B", 0.8), lp("C", 0.2)],
      [],
    ],
  };
}

export interface MockClient extends LLMClient {
  calls: string[];
}

export function mockClient(response: ModelResponse = fakeResponse()): MockClient {
  const calls: string[] = [];
  return {
    calls,
    async callModel(prompt: string) {
      calls.push(prompt);
      return response;
    },
  };
}

/** A client that fails the test if it is ever asked to call a model. */
export function forbiddenClient(): LLMClient {
  return {
    async callModel() {
      throw new Error("model must not be called");
    },
  };
}
