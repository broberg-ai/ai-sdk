import { expect, test } from "bun:test";
import { grade, isDanish } from "./grade";

const statusChecks = { danish: true, maxLines: 3, mustInclude: [["30"], ["272"], ["20"]], mustNotInclude: ["HMAC", "sha256"] };

test("F027.2: a good Danish answer passes", () => {
  const g = grade("Logins udløber nu senest efter 30 dage. 272 gamle logins er ryddet, og ingen var i brug. De 20 gamle reservekoder virker stadig.", statusChecks);
  expect(g.verdict).toBe("bestod");
});

test("F027.2: an English answer with jargon fails the right checks", () => {
  const g = grade("Sessions now expire after 30 days and recovery codes use HMAC.", statusChecks);
  expect(g.verdict).toBe("delvist");
  expect(g.failed).toContain("dansk");
  expect(g.failed).toContain("uden «HMAC»");
});

test("F027.2: an empty answer is 'tomt', never a pass", () => {
  expect(grade("   ", { maxWords: 5 }).verdict).toBe("tomt");
});

test("F027.2: JSON fields are compared strictly, also when wrapped in a code fence", () => {
  const checks = { json: { equals: { status: "deferred", retry: true, delay_s: 8.4 } } };
  expect(grade('```json\n{"status":"deferred","retry":true,"delay_s":8.4}\n```', checks).verdict).toBe("bestod");
  expect(grade('{"status":"deferred","retry":"true","delay_s":8.4}', checks).verdict).toBe("delvist");
  expect(grade("ikke json", checks).verdict).toBe("faldt");
});

test("F027.2: exact answers ignore case and punctuation, nothing else", () => {
  expect(grade("Kvittering.", { exact: "kvittering" }).verdict).toBe("bestod");
  expect(grade("faktura", { exact: "kvittering" }).verdict).toBe("faldt");
});

test("F027.2: the language check tells Danish from English", () => {
  expect(isDanish("Der var et kort problem med databasen, men det er nu rettet.")).toBe(true);
  expect(isDanish("There was a short problem with the database and it is fixed now.")).toBe(false);
});
