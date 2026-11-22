import { expect, test } from "@playwright/test";

test.describe("mock interview workflow", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => window.localStorage.clear());
  });

  test("creates a mock session and produces its simulated report", async ({
    page,
  }) => {
    await page.goto("/interview/new");

    await page.getByRole("button", { name: "Continue" }).click();
    await expect(
      page.getByRole("heading", { name: "Configure the interview" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Continue" }).click();
    await expect(
      page.getByRole("heading", { name: "Consent and privacy" }),
    ).toBeVisible();

    await page.getByLabel("I confirm I am 18 or older").check();
    await page
      .getByLabel("I consent to my audio being processed for this interview")
      .check();
    await page.getByRole("button", { name: "Continue to review" }).click();

    await expect(
      page.getByRole("heading", { name: "Review your setup" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Go to the lobby" }).click();

    await expect(page).toHaveURL(/\/interview\/lobby\/s-/);
    const sessionId = page.url().split("/").at(-1);
    expect(sessionId).toBeTruthy();

    await page
      .getByRole("button", { name: "Use simulated microphone (demo)" })
      .click();
    await expect(page.getByText("Simulated microphone active")).toBeVisible();
    await page.getByRole("button", { name: "Begin interview" }).click();

    await expect(page).toHaveURL(
      new RegExp(`/interview/session/${sessionId}$`),
    );
    await expect(
      page.getByText("Connection: simulated · stable"),
    ).toBeVisible();

    await page.getByRole("button", { name: "Exit" }).click();
    await expect(
      page.getByRole("heading", { name: "End this interview now?" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "End interview" }).click();

    await expect(page).toHaveURL(new RegExp(`/interview/report/${sessionId}$`));
    await expect(
      page.getByRole("heading", { name: "Interview report" }),
    ).toBeVisible();
    await expect(page.getByText(`Session ${sessionId}`)).toBeVisible();
  });

  test("persists privacy choices and clears only local demo data", async ({
    page,
  }) => {
    await page.goto("/settings/privacy");

    const retention = page.getByLabel("Retain interview audio for review");
    const improvement = page.getByLabel(
      "Allow anonymised use to improve the product",
    );
    await retention.click();
    await improvement.click();
    await expect(retention).toHaveAttribute("aria-checked", "true");
    await expect(improvement).toHaveAttribute("aria-checked", "true");

    await expect
      .poll(() =>
        page.evaluate(() => ({
          retention: window.localStorage.getItem(
            "interview-coach-retain-audio",
          ),
          improvement: window.localStorage.getItem(
            "interview-coach-improvement-consent",
          ),
        })),
      )
      .toEqual({ retention: "true", improvement: "true" });

    await page.getByRole("button", { name: "Clear demo data" }).click();
    await expect(
      page.getByRole("heading", {
        name: "Clear all locally stored demo data?",
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Clear demo data" }).last().click();

    await expect(page).toHaveURL("/dashboard");
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(window.localStorage).filter((key) =>
            key.startsWith("interview-coach-"),
          ),
        ),
      )
      .toEqual([]);
  });

  test("filters the bundled demo interview history", async ({ page }) => {
    await page.goto("/history");

    await page.getByLabel("Filter by mode").click();
    await page.getByRole("option", { name: "Mock interviews" }).click();
    await page.getByLabel("Filter by target role").click();
    await page.getByRole("option", { name: "Backend" }).click();

    await expect(page.getByRole("cell", { name: "Backend" })).toHaveCount(1);
    await expect(
      page.getByRole("cell", { name: "Mock interview" }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("link", { name: "View", exact: true }),
    ).toHaveAttribute("href", "/interview/report/demo-1");
  });
});
