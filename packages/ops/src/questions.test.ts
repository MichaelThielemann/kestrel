import { describe, expect, it } from "vitest";
import { OpsError } from "./errors.ts";
import { confirm, type AnswerSource, type QuestionId } from "./questions.ts";

async function refusal(source: AnswerSource, id: QuestionId): Promise<OpsError> {
  const error = await confirm(source, id, "delete 3 backups").catch((caught: unknown) => caught);
  if (!(error instanceof OpsError)) throw new Error("expected a refusal");
  return error;
}

describe("a question without an accepting answer", () => {
  it("names what would answer it", async () => {
    expect((await refusal({ answers: {}, yes: false }, "prune-delete")).message).toBe(
      'stopped: "prune-delete" needs an answer (--yes or --answers). delete 3 backups',
    );
    expect((await refusal({ answers: {}, yes: true }, "break-lock")).message).toBe(
      'stopped: "break-lock" needs an answer ("break-lock": "accept" in --answers; --yes does not answer it). delete 3 backups',
    );
  });

  it("quotes an answer of the answers file that does not accept it, with the one that does", async () => {
    expect(await refusal({ answers: { "prune-delete": "ja" }, yes: true }, "prune-delete")).toMatchObject({
      exitCode: 1,
      element: "prune-delete",
      message: 'stopped: the answers file answers "prune-delete" with "ja", which does not accept it',
      hint: 'answer "accept" to go on',
    });
  });

  it("says which answer the prompt did not get", async () => {
    const prompt = async (): Promise<string> => "";
    expect((await refusal({ answers: {}, yes: false, prompt }, "prune-delete")).message).toBe(
      'stopped at "prune-delete": the question was not answered with yes',
    );
    expect((await refusal({ answers: {}, yes: false, prompt }, "break-lock")).message).toBe(
      'stopped at "break-lock": the question was not answered with accept',
    );
  });
});
