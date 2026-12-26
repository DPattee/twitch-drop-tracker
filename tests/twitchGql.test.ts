import { describe, expect, it, vi } from "vitest";
import {
  DETAILS_BATCH_SIZE,
  TWITCH_CLIENT_ID,
  TWITCH_GQL_ENDPOINT,
  TwitchGqlError,
  fetchActiveCampaignsAndInventory,
  parseGqlResponses
} from "../src/shared/twitchGql";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("parseGqlResponses", () => {
  it("merges dashboard, dropCampaignsInProgress, and DropCampaignDetails cleanly", () => {
    const dashboardData = {
      data: {
        currentUser: {
          id: "u-1",
          dropCampaigns: [
            {
              id: "camp-1",
              name: "Winter Fest",
              status: "ACTIVE",
              startAt: "2026-12-20T00:00:00.000Z",
              endAt: "2026-12-30T00:00:00.000Z",
              game: {
                id: "g-1",
                name: "VALORANT™",
                slug: "valorant",
                boxArtURL: "https://static-cdn.jtvnw.net/ttv-boxart/valorant.jpg"
              },
              owner: { login: "valorant" }
            },
            {
              id: "camp-2",
              name: "Holiday Drops",
              status: "ACTIVE",
              startAt: "2026-12-21T00:00:00.000Z",
              endAt: "2026-12-28T00:00:00.000Z",
              game: {
                id: "g-1",
                name: "VALORANT",
                slug: "valorant"
              },
              owner: { login: "valorant" }
            }
          ]
        }
      }
    };

    const inventoryData = {
      data: {
        currentUser: {
          id: "u-1",
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "camp-1",
                name: "Winter Fest",
                status: "ACTIVE",
                startAt: "2026-12-20T00:00:00.000Z",
                endAt: "2026-12-30T00:00:00.000Z",
                game: { id: "g-1", name: "VALORANT™", slug: "valorant" },
                timeBasedDrops: [
                  {
                    id: "d-claimed",
                    name: "Card",
                    requiredMinutesWatched: 60,
                    self: { currentMinutesWatched: 60, isClaimed: true }
                  },
                  {
                    id: "d-earned",
                    name: "Spray",
                    requiredMinutesWatched: 120,
                    self: { currentMinutesWatched: 120, isClaimed: false }
                  }
                ],
                eventBasedDrops: [{ id: "sub-1", name: "Sub Badge" }]
              }
            ],
            gameEventDrops: [
              { id: "ben-a", lastAwardedAt: "2026-12-22T12:00:00.000Z" },
              { id: "ben-b", lastAwardedAt: "2026-12-20T00:00:00.000Z" }
            ]
          }
        }
      }
    };

    const detailsData = [
      {
        data: {
          user: {
            dropCampaign: {
              id: "camp-1",
              timeBasedDrops: [
                {
                  id: "d-claimed",
                  name: "Card",
                  requiredMinutesWatched: 60,
                  self: { currentMinutesWatched: 0, isClaimed: false }
                },
                {
                  id: "d-benefit-ok",
                  name: "Buddy",
                  requiredMinutesWatched: 180,
                  benefitEdges: [
                    { benefit: { id: "ben-a" } },
                    { benefit: { id: "ben-b" } }
                  ],
                  self: { currentMinutesWatched: 10, isClaimed: false }
                }
              ],
              eventBasedDrops: [
                { id: "sub-1", name: "Sub Badge" },
                { id: "sub-2", name: "Sub Emote" }
              ]
            }
          }
        }
      },
      {
        data: {
          user: {
            dropCampaign: {
              id: "camp-2",
              timeBasedDrops: [
                {
                  id: "d-open",
                  name: "Title",
                  requiredMinutesWatched: 60,
                  self: { currentMinutesWatched: 15, isClaimed: false }
                }
              ]
            }
          }
        }
      }
    ];

    const result = parseGqlResponses(dashboardData, inventoryData, detailsData);
    expect(result).toHaveLength(2);

    const camp1 = result.find((c) => c.id === "camp-1");
    expect(camp1).toBeDefined();
    expect(camp1?.gameKey).toBe("valorant");
    expect(camp1?.gameId).toBe("g-1");
    expect(camp1?.gameSlug).toBe("valorant");
    expect(camp1?.boxArtUrl).toBe(
      "https://static-cdn.jtvnw.net/ttv-boxart/valorant.jpg"
    );
    // sub-1 deduplicated across inventory + details, plus sub-2
    expect(camp1?.ignoredSubDropCount).toBe(2);

    const dClaimed = camp1?.watchDrops.find((d) => d.id === "d-claimed");
    expect(dClaimed).toMatchObject({
      isClaimed: true,
      currentMinutesWatched: 60,
      isCollected: true
    });
    const dEarned = camp1?.watchDrops.find((d) => d.id === "d-earned");
    expect(dEarned).toMatchObject({
      isClaimed: false,
      currentMinutesWatched: 120,
      isCollected: true
    });
    const dBenefitOk = camp1?.watchDrops.find((d) => d.id === "d-benefit-ok");
    expect(dBenefitOk).toMatchObject({
      isClaimed: false,
      isCollected: true
    });

    const camp2 = result.find((c) => c.id === "camp-2");
    expect(camp2?.gameKey).toBe("valorant");
    expect(camp2?.watchDrops).toHaveLength(1);
    expect(camp2?.watchDrops[0].isCollected).toBe(false);
  });

  it("supports unwrapped data and map-shaped detailsData", () => {
    const dashboardData = {
      currentUser: {
        dropCampaigns: [
          {
            id: "camp-map",
            name: "Map Campaign",
            status: "UPCOMING",
            startAt: "2027-01-01T00:00:00.000Z",
            endAt: "2027-01-10T00:00:00.000Z",
            game: { id: "g-9", name: "Pokémon™ Legends", slug: "pokemon-legends" }
          }
        ]
      }
    };

    const inventoryData = {
      currentUser: {
        inventory: {
          dropCampaignsInProgress: [],
          gameEventDrops: []
        }
      }
    };

    const detailsMap = {
      "camp-map": {
        user: {
          dropCampaign: {
            id: "camp-map",
            timeBasedDrops: [
              {
                id: "d-1",
                name: "Pokéball",
                requiredMinutesWatched: 30,
                self: { currentMinutesWatched: 0, isClaimed: false }
              }
            ]
          }
        }
      }
    };

    const result = parseGqlResponses(dashboardData, inventoryData, detailsMap);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: "camp-map",
      status: "UPCOMING",
      gameKey: "pokemon legends",
      gameSlug: "pokemon-legends"
    });
    expect(result[0].watchDrops).toHaveLength(1);
  });

  it("does not mark drop collected when benefit awarded before startAt or only partially awarded", () => {
    const dashboardData = {
      data: {
        currentUser: {
          dropCampaigns: [
            {
              id: "camp-neg",
              name: "Strict Benefit Check",
              status: "ACTIVE",
              startAt: "2026-12-20T00:00:00.000Z",
              endAt: "2026-12-30T00:00:00.000Z",
              game: { id: "g-2", name: "Rust", slug: "rust" }
            }
          ]
        }
      }
    };

    const inventoryData = {
      data: {
        currentUser: {
          inventory: {
            dropCampaignsInProgress: [
              {
                id: "camp-neg",
                game: { id: "g-2", name: "Rust" },
                timeBasedDrops: [
                  {
                    id: "d-stale-benefit",
                    name: "Old Door",
                    requiredMinutesWatched: 120,
                    benefitEdges: [{ benefit: { id: "ben-old" } }],
                    self: { currentMinutesWatched: 30, isClaimed: false }
                  },
                  {
                    id: "d-partial-benefit",
                    name: "Bundle",
                    requiredMinutesWatched: 120,
                    benefitEdges: [
                      { benefit: { id: "ben-new" } },
                      { benefit: { id: "ben-missing" } }
                    ],
                    self: { currentMinutesWatched: 30, isClaimed: false }
                  },
                  {
                    id: "d-zero-req",
                    name: "Zero Req",
                    requiredMinutesWatched: 0,
                    self: { currentMinutesWatched: 0, isClaimed: false }
                  }
                ]
              }
            ],
            gameEventDrops: [
              { id: "ben-old", lastAwardedAt: "2026-12-19T23:59:59.000Z" },
              { id: "ben-new", lastAwardedAt: "2026-12-22T00:00:00.000Z" }
            ]
          }
        }
      }
    };

    const result = parseGqlResponses(dashboardData, inventoryData);
    expect(result).toHaveLength(1);
    expect(result[0].watchDrops.every((d) => d.isCollected === false)).toBe(true);
  });

  it("excludes eventBasedDrops from watchDrops and counts them in ignoredSubDropCount", () => {
    const result = parseGqlResponses(
      {
        data: {
          currentUser: {
            dropCampaigns: [
              {
                id: "camp-sub",
                name: "Sub Only Event",
                status: "ACTIVE",
                startAt: "2026-12-20T00:00:00.000Z",
                endAt: "2026-12-30T00:00:00.000Z",
                game: { id: "g-3", name: "Minecraft" }
              }
            ]
          }
        }
      },
      { data: { currentUser: { inventory: {} } } },
      [
        {
          data: {
            user: {
              dropCampaign: {
                id: "camp-sub",
                timeBasedDrops: [],
                eventBasedDrops: [
                  { id: "e-1", name: "Sub Emote 1" },
                  { id: "e-2", name: "Sub Emote 2" },
                  { name: "Anon Sub Reward" }
                ]
              }
            }
          }
        }
      ]
    );

    expect(result).toHaveLength(1);
    expect(result[0].watchDrops).toEqual([]);
    expect(result[0].ignoredSubDropCount).toBe(3);
  });

  it("handles null and malformed fields defensively without throwing", () => {
    const result = parseGqlResponses(
      {
        data: {
          currentUser: {
            dropCampaigns: [
              null,
              {},
              { id: "missing-game" },
              { id: "empty-game", game: { name: "   " } },
              {
                id: "valid-minimal",
                status: "UNKNOWN",
                game: { name: "Apex Legends" },
                timeBasedDrops: [null, { name: "No ID" }]
              }
            ]
          }
        }
      },
      {
        data: {
          currentUser: {
            inventory: {
              dropCampaignsInProgress: null,
              gameEventDrops: [null, { id: "x", lastAwardedAt: "not-a-date" }]
            }
          }
        }
      },
      [null, { data: { user: null } }, { data: { user: { dropCampaign: null } } }]
    );

    expect(result).toEqual([
      {
        id: "valid-minimal",
        name: "Apex Legends",
        status: "EXPIRED",
        gameId: "",
        gameKey: "apex legends",
        gameName: "Apex Legends",
        startAt: "",
        endAt: "",
        watchDrops: [],
        ignoredSubDropCount: 0
      }
    ]);
  });
});

describe("fetchActiveCampaignsAndInventory", () => {
  it("rejects empty or whitespace authToken as logged_out without calling fetch", async () => {
    const mockFetch = vi.fn<typeof fetch>();

    await expect(fetchActiveCampaignsAndInventory("   ", mockFetch)).rejects.toMatchObject({
      name: "TwitchGqlError",
      authState: "logged_out"
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("classifies HTTP 401 as logged_out", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ message: "unauthorized" }, 401)
    );

    await expect(fetchActiveCampaignsAndInventory("tok", mockFetch)).rejects.toMatchObject({
      authState: "logged_out"
    });
  });

  it("classifies null currentUser as logged_out", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse([
        { data: { currentUser: null } },
        { data: { currentUser: { inventory: {} } } }
      ])
    );

    await expect(fetchActiveCampaignsAndInventory("tok", mockFetch)).rejects.toMatchObject({
      authState: "logged_out"
    });
  });

  it("classifies auth GQL error messages as logged_out", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse([
        { errors: [{ message: "Invalid OAuth token" }], data: null },
        { data: { currentUser: { inventory: {} } } }
      ])
    );

    await expect(fetchActiveCampaignsAndInventory("tok", mockFetch)).rejects.toMatchObject({
      authState: "logged_out"
    });
  });

  it("classifies HTTP 500 and network rejections as error", async () => {
    const serverErrFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("boom", { status: 500 }));
    await expect(
      fetchActiveCampaignsAndInventory("tok", serverErrFetch)
    ).rejects.toMatchObject({
      authState: "error"
    });

    const netErrFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(
      fetchActiveCampaignsAndInventory("tok", netErrFetch)
    ).rejects.toMatchObject({
      authState: "error"
    });
  });

  it("classifies invalid JSON and malformed response shapes as error", async () => {
    const invalidJsonFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{not json", { status: 200 }));
    await expect(
      fetchActiveCampaignsAndInventory("tok", invalidJsonFetch)
    ).rejects.toMatchObject({
      authState: "error"
    });

    const wrongShapeFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ data: {} }));
    await expect(
      fetchActiveCampaignsAndInventory("tok", wrongShapeFetch)
    ).rejects.toBeInstanceOf(TwitchGqlError);

    const missingRootFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse([{ data: {} }, { data: {} }]));
    await expect(
      fetchActiveCampaignsAndInventory("tok", missingRootFetch)
    ).rejects.toMatchObject({
      authState: "error"
    });
  });

  it("chunks 30 unexpanded active campaigns into Stage 2 batches of 25 and 5 with required headers and never queries owner.login", async () => {
    const unexpandedActive = Array.from({ length: 30 }, (_, idx) => ({
      id: `active-${idx}`,
      name: `Campaign ${idx}`,
      status: "ACTIVE",
      startAt: "2026-12-20T00:00:00.000Z",
      endAt: "2026-12-30T00:00:00.000Z",
      game: { id: `g-${idx}`, name: `Game ${idx}`, slug: `game-${idx}` },
      owner: { id: `org-${idx}`, name: `Studio ${idx}` }
    }));

    const alreadyExpanded = {
      id: "already-expanded",
      name: "Expanded Campaign",
      status: "ACTIVE",
      startAt: "2026-12-20T00:00:00.000Z",
      endAt: "2026-12-30T00:00:00.000Z",
      game: { id: "g-exp", name: "Expanded Game", slug: "expanded-game" },
      owner: { id: "org-exp", name: "Expanded Studio" }
    };

    const upcomingCampaign = {
      id: "upcoming-1",
      name: "Upcoming Campaign",
      status: "UPCOMING",
      startAt: "2027-01-01T00:00:00.000Z",
      endAt: "2027-01-10T00:00:00.000Z",
      game: { id: "g-up", name: "Upcoming Game" }
    };

    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const reqInit = init ?? {};
      calls.push({ url, init: reqInit });

      const ops = JSON.parse(String(reqInit.body)) as Array<{
        operationName: string;
        query: string;
        variables?: { dropID: string; channelLogin: string };
      }>;

      if (calls.length === 1) {
        return jsonResponse([
          {
            data: {
              currentUser: {
                id: "u-1",
                login: "viewer_login",
                dropCampaigns: [
                  ...unexpandedActive,
                  alreadyExpanded,
                  upcomingCampaign
                ]
              }
            }
          },
          {
            data: {
              currentUser: {
                id: "u-1",
                inventory: {
                  dropCampaignsInProgress: [
                    {
                      ...alreadyExpanded,
                      timeBasedDrops: [
                        {
                          id: "d-exp",
                          name: "Expanded Drop",
                          requiredMinutesWatched: 30,
                          self: { currentMinutesWatched: 30, isClaimed: false }
                        }
                      ]
                    }
                  ],
                  gameEventDrops: []
                }
              }
            }
          }
        ]);
      }

      return jsonResponse(
        ops.map((op) => ({
          data: {
            user: {
              dropCampaign: {
                id: op.variables?.dropID,
                timeBasedDrops: [
                  {
                    id: `drop-${op.variables?.dropID}`,
                    name: "Reward",
                    requiredMinutesWatched: 60,
                    self: { currentMinutesWatched: 0, isClaimed: false }
                  }
                ]
              }
            }
          }
        }))
      );
    });

    const campaigns = await fetchActiveCampaignsAndInventory(
      "secret-test-token",
      mockFetch
    );

    expect(DETAILS_BATCH_SIZE).toBe(25);
    expect(calls).toHaveLength(3);

    for (const call of calls) {
      expect(call.url).toBe(TWITCH_GQL_ENDPOINT);
      expect(call.init.method).toBe("POST");
      const headers = call.init.headers as Record<string, string>;
      expect(headers["Client-Id"]).toBe(TWITCH_CLIENT_ID);
      expect(headers["Authorization"]).toBe("OAuth secret-test-token");
      expect(headers["Content-Type"]).toBe("application/json");

      const ops = JSON.parse(String(call.init.body)) as Array<{ query: string }>;
      for (const op of ops) {
        expect(op.query).not.toMatch(/owner\s*\{[^}]*\blogin\b/);
      }
    }

    const stage1Ops = JSON.parse(String(calls[0].init.body)) as Array<{
      operationName: string;
    }>;
    expect(stage1Ops.map((op) => op.operationName)).toEqual([
      "ViewerDropsDashboard",
      "Inventory"
    ]);

    const batch1Ops = JSON.parse(String(calls[1].init.body)) as Array<{
      operationName: string;
      variables: { dropID: string; channelLogin: string };
    }>;
    const batch2Ops = JSON.parse(String(calls[2].init.body)) as Array<{
      operationName: string;
      variables: { dropID: string; channelLogin: string };
    }>;

    expect(batch1Ops).toHaveLength(25);
    expect(batch2Ops).toHaveLength(5);
    expect(batch1Ops[0]).toMatchObject({
      operationName: "DropCampaignDetails",
      variables: { dropID: "active-0", channelLogin: "viewer_login" }
    });
    expect(batch2Ops[4]).toMatchObject({
      operationName: "DropCampaignDetails",
      variables: { dropID: "active-29", channelLogin: "viewer_login" }
    });

    expect(campaigns).toHaveLength(32);
    const expanded = campaigns.find((c) => c.id === "already-expanded");
    expect(expanded?.watchDrops[0].isCollected).toBe(true);
    const lastActive = campaigns.find((c) => c.id === "active-29");
    expect(lastActive?.watchDrops).toHaveLength(1);
  });

  it("skips Stage 2 when ViewerDropsDashboard already includes timeBasedDrops", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse([
        {
          data: {
            currentUser: {
              id: "u-1",
              login: "viewer_login",
              dropCampaigns: [
                {
                  id: "dash-expanded",
                  name: "Dashboard Campaign",
                  status: "ACTIVE",
                  startAt: "2026-12-20T00:00:00.000Z",
                  endAt: "2026-12-30T00:00:00.000Z",
                  game: { id: "g-1", name: "VALORANT", slug: "valorant" },
                  owner: { id: "org-1", name: "Riot Games" },
                  timeBasedDrops: [
                    {
                      id: "d-1",
                      name: "Buddy",
                      requiredMinutesWatched: 60,
                      self: { currentMinutesWatched: 15, isClaimed: false }
                    }
                  ],
                  eventBasedDrops: [{ id: "sub-1", name: "Sub Badge" }]
                }
              ]
            }
          }
        },
        {
          data: {
            currentUser: {
              id: "u-1",
              inventory: {
                dropCampaignsInProgress: [],
                gameEventDrops: []
              }
            }
          }
        }
      ])
    );

    const campaigns = await fetchActiveCampaignsAndInventory("tok", mockFetch);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(campaigns).toHaveLength(1);
    expect(campaigns[0].watchDrops).toHaveLength(1);
    expect(campaigns[0].watchDrops[0].currentMinutesWatched).toBe(15);
    expect(campaigns[0].ignoredSubDropCount).toBe(1);
  });

  it("preserves Stage 1 + Inventory campaigns on non-auth Stage 2 errors but rethrows logged_out errors", async () => {
    const stage1Payload = [
      {
        data: {
          currentUser: {
            id: "u-1",
            login: "viewer_login",
            dropCampaigns: [
              {
                id: "active-unexpanded",
                name: "Unexpanded Campaign",
                status: "ACTIVE",
                startAt: "2026-12-20T00:00:00.000Z",
                endAt: "2026-12-30T00:00:00.000Z",
                game: { id: "g-1", name: "Game One", slug: "game-one" },
                owner: { id: "org-1", name: "Studio One" }
              }
            ]
          }
        }
      },
      {
        data: {
          currentUser: {
            id: "u-1",
            inventory: {
              dropCampaignsInProgress: [
                {
                  id: "in-progress",
                  name: "In Progress Campaign",
                  status: "ACTIVE",
                  startAt: "2026-12-20T00:00:00.000Z",
                  endAt: "2026-12-30T00:00:00.000Z",
                  game: { id: "g-2", name: "Game Two", slug: "game-two" },
                  timeBasedDrops: [
                    {
                      id: "d-prog",
                      name: "Skin",
                      requiredMinutesWatched: 60,
                      self: { currentMinutesWatched: 30, isClaimed: false }
                    }
                  ]
                }
              ],
              gameEventDrops: []
            }
          }
        }
      }
    ];

    const integrityFailFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(stage1Payload))
      .mockResolvedValueOnce(
        jsonResponse([
          {
            errors: [
              {
                message: "failed integrity check",
                extensions: { code: "IntegrityCheckFailed" }
              }
            ],
            data: { user: { dropCampaign: null } }
          }
        ])
      );

    const preserved = await fetchActiveCampaignsAndInventory(
      "tok",
      integrityFailFetch
    );
    expect(preserved).toHaveLength(2);
    expect(
      preserved.find((c) => c.id === "in-progress")?.watchDrops
    ).toHaveLength(1);
    expect(
      preserved.find((c) => c.id === "active-unexpanded")?.gameName
    ).toBe("Game One");

    const stage2LoggedOutFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(stage1Payload))
      .mockResolvedValueOnce(
        jsonResponse([{ errors: [{ message: "unauthenticated" }] }])
      );

    await expect(
      fetchActiveCampaignsAndInventory("tok", stage2LoggedOutFetch)
    ).rejects.toMatchObject({
      authState: "logged_out"
    });
  });
});
