import { expect, it } from "vitest";

import { SCOOTER_ENV_TIMEOUT_S } from "../../src/acp/gooseExtensions.js";
import { WAIT_MAX_MS } from "../../src/notify/tools.js";

it("lets the blocking wait run to its cap before goose times the tool out", () => {
  expect(SCOOTER_ENV_TIMEOUT_S * 1_000).toBeGreaterThan(WAIT_MAX_MS);
});
