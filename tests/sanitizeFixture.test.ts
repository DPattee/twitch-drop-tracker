// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { sanitizeDomFixture, sanitizeGqlFixture } from "../scripts/sanitizeFixture.mjs";
import { findCampaignRowElements } from "../src/content/domParser";
import { parseGqlResponses } from "../src/shared/twitchGql";

describe("sanitizeFixture", () => {
  it("redacts user PII and tokens from GQL payloads while keeping parseGqlResponses compatible", () => {
    const rawDashboard = {
      data: {
        currentUser: {
          id: "987654321",
          login: "my_private_login",
          displayName: "MyRealDisplayName",
          email: "user@example.com",
          authToken: "oauth:supersecret123456789",
          dropCampaigns: [
            {
              id: "camp-1",
              name: "Winter Drops",
              status: "ACTIVE",
              startAt: "2026-12-20T00:00:00.000Z",
              endAt: "2026-12-30T00:00:00.000Z",
              game: { id: "g-1", name: "VALORANT", slug: "valorant" },
              timeBasedDrops: [
                {
                  id: "d-1",
                  name: "Card",
                  requiredMinutesWatched: 60,
                  self: { currentMinutesWatched: 30, isClaimed: false }
                }
              ]
            }
          ]
        }
      }
    };

    const rawInventory = {
      data: {
        currentUser: {
          id: "987654321",
          inventory: {
            dropCampaignsInProgress: [],
            gameEventDrops: []
          }
        }
      },
      note: "bearer abcdefghijklmnop"
    };

    const cleanDashboard = sanitizeGqlFixture(rawDashboard);
    const cleanInventory = sanitizeGqlFixture(rawInventory);
    const serialized = JSON.stringify({ cleanDashboard, cleanInventory });

    expect(serialized).not.toContain("987654321");
    expect(serialized).not.toContain("my_private_login");
    expect(serialized).not.toContain("MyRealDisplayName");
    expect(serialized).not.toContain("user@example.com");
    expect(serialized).not.toContain("supersecret123456789");
    expect(serialized).not.toContain("abcdefghijklmnop");
    expect(serialized).toContain("redacted_viewer");

    const parsed = parseGqlResponses(cleanDashboard, cleanInventory);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      id: "camp-1",
      gameKey: "valorant",
      gameName: "VALORANT"
    });
    expect(parsed[0].watchDrops).toHaveLength(1);
  });

  it("extracts <main>, strips scripts/styles/handlers/tokens, and remains parseable by findCampaignRowElements", () => {
    const rawHtml = `
      <html>
        <head><style>.secret { color: red; }</style></head>
        <body>
          <header>Header</header>
          <main data-user-id="12345" onclick="alert(1)">
            <!-- secret comment -->
            <script>window.token = "oauth:supersecrettoken12345";</script>
            <div class="accordion-item">
              <button aria-expanded="false" onmouseover="steal()" data-auth-token="xyz">
                <img src="box.jpg" alt="VALORANT" />
                <h3>VALORANT</h3>
                <p>Season Drops</p>
                <span>Dec 21 - Dec 28, 2026</span>
              </button>
            </div>
          </main>
        </body>
      </html>
    `;

    const cleaned = sanitizeDomFixture(rawHtml);

    expect(cleaned).not.toContain("<script");
    expect(cleaned).not.toContain("<style");
    expect(cleaned).not.toContain("onclick=");
    expect(cleaned).not.toContain("onmouseover=");
    expect(cleaned).not.toContain("data-user-id=");
    expect(cleaned).not.toContain("data-auth-token=");
    expect(cleaned).not.toContain("secret comment");
    expect(cleaned).not.toContain("supersecrettoken12345");
    expect(cleaned).not.toContain("<header");

    document.body.innerHTML = cleaned;
    const rows = findCampaignRowElements(document);
    expect(rows).toHaveLength(1);
    expect(rows[0].gameName).toBe("VALORANT");
    expect(rows[0].gameKey).toBe("valorant");
  });
});
