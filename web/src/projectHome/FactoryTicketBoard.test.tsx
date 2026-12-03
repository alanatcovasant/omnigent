import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { factoryKeys, type TicketGroupLane } from "@/lib/factoryApi";
import { sessionUpdatesSocket, type SessionUpdatesFrame } from "@/lib/sessionUpdatesSocket";
import { watchTicketActivity } from "@/lib/ticketActivityUpdates";
import { LEVEL_EDIT, LEVEL_MANAGE, LEVEL_READ } from "@/lib/permissionsApi";
import { ProjectHomePage } from "@/pages/ProjectHomePage";
import { eventSummary } from "./FactoryTicketPanel";
import {
  ProjectHomeHeaderActions,
  useProjectBoardSearchStore,
  useProjectComposerStore,
} from "./ProjectHomeHeader";

vi.mock("@/shell/Sidebar", () => ({ useProjectFolderMenu: vi.fn() }));
vi.mock("@/shell/NewChatDialog", () => ({
  NewChatLandingScreen: ({ onClose }: { onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      Close new session composer
    </button>
  ),
}));
vi.mock("@/projectHome/ProjectKanbanBoard", () => ({
  ProjectKanbanBoard: () => <p data-testid="sessions-board">Sessions</p>,
}));

vi.mock("@/lib/ticketActivityUpdates", () => ({ watchTicketActivity: vi.fn() }));

const PROJECT_ID = "0123456789abcdef0123456789abcdef";
const TICKET_ID = "fedcba9876543210fedcba9876543210";
const NEW_TICKET_ID = "aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb";
// Every Factory route a project home could call; none may be called while it's off.
const FACTORY_ROUTE = /\/factory\b|\/tickets\b|\/read-state\b/;

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

type Reply = [status: number, body: unknown];

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    project_id: PROJECT_ID,
    title: "Fix the login redirect",
    description: "It loops after sign-in.",
    stage_id: "open",
    labels: [],
    related_ids: [],
    latest_update: "Looking into it",
    requested_by: "owner@example.com",
    comment_count: 1,
    last_position: 1,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_100,
    ask: null,
    ...overrides,
  };
}

const events = [
  {
    id: "event-0",
    ticket_id: TICKET_ID,
    position: 0,
    kind: "created",
    user_id: "owner@example.com",
    session_id: null,
    payload: { title: "Fix the login redirect" },
    created_at: 1_700_000_000,
  },
  {
    id: "event-1",
    ticket_id: TICKET_ID,
    position: 1,
    kind: "comment",
    user_id: "owner@example.com",
    session_id: null,
    payload: { text: "Seen on staging too.", audience: "human" },
    created_at: 1_700_000_100,
  },
];

/**
 * A server for one project named Payments. `owned` lists it among the caller's own
 * projects with *optedIn* as its opt-in; otherwise it's shared with the caller at
 * *level*. `override` answers a request first, and `extraSettings` adds to each settings read.
 */
function serve({
  owned,
  optedIn = true,
  level,
  extraSettings,
  override,
}: {
  owned: boolean;
  optedIn?: boolean;
  level: number;
  extraSettings?: () => Record<string, unknown>;
  override?: (
    method: string,
    path: string,
    body: unknown,
    url: URL,
  ) => Reply | undefined | Promise<Reply | undefined>;
}): Recorded[] {
  const recorded: Recorded[] = [];
  const settings = {
    project_id: PROJECT_ID,
    enabled: true,
    mandate: "",
    stages: {
      stages: [
        { id: "open", name: "Open", is_complete: false },
        { id: "done", name: "Done", is_complete: true },
      ],
      initial_stage_id: "open",
    },
    permission_level: level,
  };
  const list = (data: unknown[]) => ({ object: "list", data, next_cursor: null });
  async function answer(method: string, url: URL, body: unknown): Promise<Reply> {
    const path = url.pathname;
    const fromOverride = await override?.(method, path, body, url);
    if (fromOverride) return fromOverride;
    const project = `/v1/projects/${PROJECT_ID}`;
    const stage = url.searchParams.get("stage_id");
    if (path === "/v1/sessions/projects") {
      return [200, owned ? [{ id: PROJECT_ID, name: "Payments" }] : []];
    }
    if (path === "/v1/factory/shared-projects") {
      return [
        200,
        list(
          owned
            ? []
            : [
                {
                  id: PROJECT_ID,
                  name: "Payments",
                  config: {},
                  shared: true,
                  permission_level: level,
                },
              ],
        ),
      ];
    }
    if (path === project) {
      return [200, { id: PROJECT_ID, name: "Payments", config: { factory: { enabled: optedIn } } }];
    }
    if (path === `${project}/factory`) {
      return optedIn ? [200, { ...settings, ...extraSettings?.() }] : [404, {}];
    }
    if (path === `${project}/tickets/summary`) {
      return [200, { stages: [{ id: "open", name: "Open", count: 1, more: false }] }];
    }
    if (path === `${project}/tickets` && method === "GET") {
      return [200, list(stage === "open" ? [ticket()] : [])];
    }
    if (path === `${project}/read-state`) {
      return [
        200,
        list(
          stage === "open"
            ? [{ ticket_id: TICKET_ID, last_position: 1, seen_position: null, unread: true }]
            : [],
        ),
      ];
    }
    if (path === `${project}/tickets` && method === "POST") {
      return [200, ticket({ id: NEW_TICKET_ID, ...(body as object), comment_count: 0 })];
    }
    const ticketMatch = new RegExp(`^${project}/tickets/([0-9a-f]+)(/.*)?$`).exec(path);
    if (ticketMatch) {
      const [, id, rest = ""] = ticketMatch;
      if (rest === "") return [200, ticket({ id })];
      if (rest === "/events") return [200, list(id === TICKET_ID ? events : [])];
      if (rest === "/sessions") return [200, list([])];
      if (rest === "/seen") return [200, { ticket_id: id, seen_position: 1 }];
      if (rest === "/comments") {
        return [200, { ticket: ticket({ id }), comment: { ...events[1], position: 2 } }];
      }
    }
    return [404, { error: { code: "not_found", message: "Not found." } }];
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      recorded.push({ method, path: `${url.pathname}${url.search}`, body });
      const [status, reply] = await answer(method, url, body);
      return new Response(JSON.stringify(reply), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return recorded;
}

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <output data-testid="location">{`${location.pathname}${location.search}`}</output>
      <Link to="/elsewhere">Leave project</Link>
    </>
  );
}

function renderHome(
  factory: boolean,
  entry = "/projects/Payments",
  options: {
    client?: QueryClient;
    factoryAvailable?: boolean;
    push?: boolean;
  } = {},
) {
  const client =
    options.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CapabilitiesProvider
        info={{
          ...FALLBACK_SERVER_INFO,
          features: { factory },
          ticket_activity_push: options.push === true,
          factory_available: "factoryAvailable" in options ? options.factoryAvailable : factory,
        }}
      >
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route
              path="/projects/:projectName"
              element={
                <>
                  <ProjectHomeHeaderActions projectName="Payments" />
                  <ProjectHomePage />
                </>
              }
            />
            <Route path="/elsewhere" element={<p>Elsewhere</p>} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </CapabilitiesProvider>
    </QueryClientProvider>,
  );
  return client;
}

function factoryRequests(recorded: Recorded[]): string[] {
  return recorded.map((request) => request.path).filter((path) => FACTORY_ROUTE.test(path));
}

async function openTicketCard() {
  const lane = await screen.findByRole("region", { name: "Open" });
  const card = await within(lane).findByRole("link", { name: /Fix the login redirect/ });
  fireEvent.click(card);
  return screen.findByTestId("factory-ticket-panel");
}

function captureSessionFrames() {
  const listeners = new Set<(frame: SessionUpdatesFrame) => void>();
  vi.spyOn(sessionUpdatesSocket, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  return (frame: SessionUpdatesFrame) => {
    for (const listener of listeners) listener(frame);
  };
}

beforeEach(() => {
  vi.mocked(watchTicketActivity)
    .mockReset()
    .mockReturnValue(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useProjectBoardSearchStore.setState({ query: "" });
});

describe("Expanded Factory ticket", () => {
  it("keeps a failed description save visible when changing the stage", async () => {
    let refuseStage = true;
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (method, _path, body) => {
        if (method !== "PATCH") return undefined;
        if ("description" in (body as object)) {
          return [409, { error: { code: "conflict", message: "Description save refused" } }];
        }
        return refuseStage
          ? [409, { error: { code: "conflict", message: "Stage update refused" } }]
          : undefined;
      },
    });
    renderHome(true);
    const panel = await openTicketCard();
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
    const description = within(panel).getByRole("textbox", { name: "Description" });
    fireEvent.change(description, { target: { value: "Keep unsaved edit" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("Description save refused");
    const stage = within(panel).getByRole("combobox", { name: "Stage" });
    fireEvent.keyDown(stage, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    await within(panel).findByText(/Stage update refused/);
    expect(within(panel).getAllByRole("alert")).toHaveLength(2);

    refuseStage = false;
    fireEvent.keyDown(stage, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    await waitFor(() => expect(within(panel).queryByText(/Stage update refused/)).toBeNull());
    expect(within(panel).getByRole("alert")).toHaveTextContent("Description save refused");
    expect(within(panel).getByRole("textbox", { name: "Description" })).toBe(description);
    expect(description).toHaveValue("Keep unsaved edit");
  });

  it("restores the ticket when opening the composer without losing mounted drafts", async () => {
    serve({ owned: true, level: LEVEL_EDIT });
    renderHome(true);
    const panel = await openTicketCard();
    const comment = await within(panel).findByRole("textbox", { name: "Comment" });
    fireEvent.change(comment, { target: { value: "Keep ticket draft" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Expand ticket" }));
    const board = screen.getByTestId("factory-ticket-board");
    expect(board.parentElement?.parentElement).toHaveAttribute("hidden");

    act(() => useProjectComposerStore.getState().setOpen(true));
    const composer = screen.getByTestId("project-floating-composer");
    expect(board.parentElement?.parentElement).not.toHaveAttribute("hidden");
    expect(within(panel).getByRole("button", { name: "Expand ticket" })).toBeInTheDocument();
    expect(board.parentElement?.parentElement).toContainElement(composer);

    fireEvent.click(within(panel).getByRole("button", { name: "Expand ticket" }));
    expect(board.parentElement?.parentElement).toHaveAttribute("hidden");
    expect(screen.queryByTestId("project-floating-composer")).toBeNull();
    expect(useProjectComposerStore.getState().open).toBe(false);
    act(() => useProjectComposerStore.getState().setOpen(true));
    expect(board.parentElement?.parentElement).not.toHaveAttribute("hidden");
    expect(within(panel).getByRole("textbox", { name: "Comment" })).toBe(comment);
    expect(comment).toHaveValue("Keep ticket draft");
  });

  it("preserves description and comment drafts and keeps property errors in the main column", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (method) =>
        method === "PATCH"
          ? [409, { error: { code: "conflict", message: "Stage update refused" } }]
          : undefined,
    });
    renderHome(true);
    const panel = await openTicketCard();
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
    const title = within(panel).getByRole("textbox", { name: "Title" });
    const description = within(panel).getByRole("textbox", { name: "Description" });
    expect(title.closest("header")).not.toBeNull();
    expect((title as HTMLInputElement).form).toBe(description.closest("form"));
    fireEvent.change(title, { target: { value: "Unsaved title" } });
    const comment = within(panel).getByRole("textbox", { name: "Comment" });
    fireEvent.change(description, { target: { value: "Unsaved description" } });
    fireEvent.change(comment, { target: { value: "Unsaved comment" } });
    const board = screen.getByTestId("factory-ticket-board");
    fireEvent.click(within(panel).getByRole("button", { name: "Expand ticket" }));
    const properties = within(panel).getByRole("complementary", { name: "Ticket properties" });
    expect(within(properties).getByText("Requested by")).toBeInTheDocument();
    expect(within(properties).queryByText("Owner")).toBeNull();
    expect(within(properties).queryByText("Cost")).toBeNull();
    fireEvent.keyDown(within(properties).getByRole("combobox", { name: "Stage" }), {
      key: "ArrowDown",
    });
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    expect(
      await within(screen.getByTestId("factory-ticket-main")).findByRole("alert"),
    ).toHaveTextContent("Stage update refused");
    expect(within(properties).queryByRole("alert")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Restore ticket panel" }));
    expect(screen.getByTestId("factory-ticket-board")).toBe(board);
    expect(within(panel).getByRole("textbox", { name: "Description" })).toBe(description);
    expect(description).toHaveValue("Unsaved description");
    expect(within(panel).getByRole("textbox", { name: "Title" })).toBe(title);
    expect(title).toHaveValue("Unsaved title");
    expect(title.closest("header")).not.toBeNull();
    expect(within(panel).getByRole("textbox", { name: "Comment" })).toBe(comment);
    expect(comment).toHaveValue("Unsaved comment");
    expect(within(panel).getByRole("alert")).toHaveTextContent("Stage update refused");
  });

  it("restores before closing on Escape, and the Board link preserves other query parameters", async () => {
    serve({ owned: true, level: LEVEL_EDIT });
    renderHome(true, `/projects/Payments?filter=open&ticket=${TICKET_ID}`);
    const panel = await screen.findByTestId("factory-ticket-panel");
    fireEvent.click(await within(panel).findByRole("button", { name: "Expand ticket" }));
    expect(within(panel).getByRole("link", { name: "Board" })).toHaveAttribute(
      "href",
      "/projects/Payments?filter=open",
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(within(panel).getByRole("button", { name: "Expand ticket" })).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Expand ticket" }));
    fireEvent.click(within(panel).getByRole("link", { name: "Board" }));
    await waitFor(() => expect(screen.queryByTestId("factory-ticket-panel")).toBeNull());
    expect(screen.getByTestId("location")).toHaveTextContent("/projects/Payments?filter=open");
    fireEvent.click(screen.getByRole("link", { name: /Fix the login redirect/ }));
    const reopened = await screen.findByTestId("factory-ticket-panel");
    expect(
      await within(reopened).findByRole("button", { name: "Expand ticket" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("factory-ticket-panel")).toBeNull());
  });

  it.each([
    { level: LEVEL_EDIT, canEdit: true },
    { level: LEVEL_READ, canEdit: false },
  ])("keeps Stage and Reopen together at level $level", async ({ level, canEdit }) => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
    const recorded = serve({
      owned: false,
      level,
      override: (method, path) =>
        path === `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}` && method === "GET"
          ? [200, ticket({ stage_id: "done" })]
          : undefined,
    });
    renderHome(true);
    const panel = await openTicketCard();
    fireEvent.click(await within(panel).findByRole("button", { name: "Expand ticket" }));
    const row = within(panel).getByTestId("factory-ticket-stage");
    expect(row).not.toHaveClass("flex-wrap");
    if (canEdit) {
      expect(within(row).getByRole("combobox", { name: "Stage" })).toHaveClass("min-w-0");
      fireEvent.click(within(row).getByRole("button", { name: /Reopen/ }));
      await waitFor(() =>
        expect(recorded).toContainEqual({
          method: "PATCH",
          path: `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`,
          body: { stage_id: "open" },
        }),
      );
    } else {
      expect(within(row).getByText("Done")).toBeInTheDocument();
      expect(within(row).queryByRole("button", { name: /Reopen/ })).toBeNull();
      expect(recorded.some((request) => request.method === "PATCH")).toBe(false);
    }
  });
});

describe("Factory project home gate", () => {
  it.each([false, true])(
    "waits for server capabilities before mounting a board (factory=%s)",
    async (factory) => {
      const recorded = serve({ owned: true, level: LEVEL_READ });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      function Home({ loading }: { loading: boolean }) {
        return (
          <QueryClientProvider client={client}>
            <CapabilitiesProvider
              info={
                loading
                  ? "loading"
                  : { ...FALLBACK_SERVER_INFO, features: { factory }, factory_available: factory }
              }
            >
              <MemoryRouter initialEntries={["/projects/Payments"]}>
                <Routes>
                  <Route
                    path="/projects/:projectName"
                    element={
                      <>
                        <ProjectHomeHeaderActions projectName="Payments" />
                        <ProjectHomePage />
                      </>
                    }
                  />
                </Routes>
              </MemoryRouter>
            </CapabilitiesProvider>
          </QueryClientProvider>
        );
      }
      const view = render(<Home loading />);
      expect(screen.getByLabelText("Loading project")).toBeInTheDocument();
      expect(screen.queryByTestId("sessions-board")).toBeNull();
      expect(recorded).toEqual([]);
      view.rerender(<Home loading={false} />);
      expect(
        await screen.findByTestId(factory ? "factory-ticket-board" : "sessions-board"),
      ).toBeInTheDocument();
    },
  );

  it("keeps the sessions board and makes no Factory request while the flag is off", async () => {
    const recorded = serve({ owned: true, level: LEVEL_MANAGE });
    renderHome(false);
    expect(screen.getByTestId("sessions-board")).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    });
    expect(factoryRequests(recorded)).toEqual([]);
    expect(screen.queryByTestId("factory-ticket-board")).toBeNull();
  });

  it("lets a shared grantee enter when only the owner has the personal Factory flag", async () => {
    serve({ owned: false, level: LEVEL_READ });
    renderHome(false, undefined, { factoryAvailable: true });
    expect(await screen.findByTestId("factory-ticket-board")).toBeInTheDocument();
  });

  it("does not probe owned projects when the owner's personal Factory flag is off", async () => {
    const recorded = serve({ owned: true, level: LEVEL_MANAGE });
    renderHome(false, undefined, { factoryAvailable: true });
    expect(await screen.findByTestId("sessions-board")).toBeInTheDocument();
    expect(factoryRequests(recorded)).toEqual([]);
  });

  it.each([false, undefined])(
    "keeps sessions without Factory requests when runtime availability is %s",
    async (factoryAvailable) => {
      const recorded = serve({ owned: true, level: LEVEL_MANAGE });
      renderHome(true, undefined, { factoryAvailable });
      expect(await screen.findByTestId("sessions-board")).toBeInTheDocument();
      expect(factoryRequests(recorded)).toEqual([]);
    },
  );

  it("keeps the sessions board when the project hasn't turned Factory on", async () => {
    const recorded = serve({ owned: true, optedIn: false, level: LEVEL_MANAGE });
    renderHome(true);
    expect(await screen.findByTestId("sessions-board")).toBeInTheDocument();
    // Only settings are probed; a server 404 keeps ticket requests disabled.
    expect(factoryRequests(recorded)).toEqual([`/v1/projects/${PROJECT_ID}/factory`]);
    expect(screen.queryByTestId("factory-ticket-board")).toBeNull();
  });

  it("shows the ticket board for an owner's project that has Factory on", async () => {
    serve({ owned: true, level: LEVEL_MANAGE });
    renderHome(true);
    expect(await screen.findByTestId("factory-ticket-board")).toBeInTheDocument();
    expect(screen.queryByTestId("sessions-board")).toBeNull();
    expect(await screen.findByRole("region", { name: "Done" })).toHaveTextContent("No tickets");
  });
});

describe("Factory ticket board levels", () => {
  it("hides cached details after a denied refetch without a live socket", async () => {
    let denied = false;
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (method, path) =>
        denied && method === "GET" && path === `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`
          ? [403, { error: { code: "forbidden", message: "Access denied" } }]
          : undefined,
    });
    const client = renderHome(true);
    const panel = await openTicketCard();
    await within(panel).findByText("Seen on staging too.");
    fireEvent.click(within(panel).getByRole("button", { name: "Edit" }));
    fireEvent.change(within(panel).getByRole("textbox", { name: "Title" }), {
      target: { value: "Pending title draft" },
    });
    denied = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: factoryKeys.ticket(PROJECT_ID, TICKET_ID) });
    });
    expect(await within(panel).findByRole("alert")).toHaveTextContent("Couldn’t load this ticket.");
    expect(within(panel).getByRole("heading", { name: "Ticket" })).toBeInTheDocument();
    expect(within(panel).queryByText("It loops after sign-in.")).toBeNull();
    expect(within(panel).queryByText("Seen on staging too.")).toBeNull();
    expect(within(panel).queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(within(panel).queryByDisplayValue("Pending title draft")).toBeNull();
    denied = false;
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    await within(panel).findByText("Seen on staging too.");
    expect(within(panel).getByRole("textbox", { name: "Title" })).toHaveValue(
      "Pending title draft",
    );
  });

  it("hides revoked details and re-subscribes activity only after Try again succeeds", async () => {
    const emitFrame = captureSessionFrames();
    let activity: ((frame: SessionUpdatesFrame) => void) | undefined;
    vi.mocked(watchTicketActivity).mockImplementation((_ticket, listener) => {
      activity = listener;
      return () => {
        activity = undefined;
      };
    });
    let detailReads = 0;
    let finishRetry!: (reply: Reply) => void;
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (method, path) => {
        if (method === "GET" && path === `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`) {
          detailReads += 1;
          if (detailReads === 2)
            return [403, { error: { code: "forbidden", message: "Access denied" } }];
          if (detailReads === 3)
            return new Promise<Reply>((resolve) => {
              finishRetry = resolve;
            });
        }
        return undefined;
      },
    });
    const client = renderHome(true, "/projects/Payments", { push: true });
    const panel = await openTicketCard();
    await within(panel).findByText("Seen on staging too.");
    const registrations = vi.mocked(watchTicketActivity).mock.calls.length;
    fireEvent.click(within(panel).getByRole("button", { name: "Edit" }));
    fireEvent.change(within(panel).getByRole("textbox", { name: "Title" }), {
      target: { value: "Pending title draft" },
    });
    const removeTicket = () => {
      const frame = {
        type: "ticket_removed" as const,
        project_id: PROJECT_ID,
        ticket_id: TICKET_ID,
      };
      activity?.(frame);
      emitFrame(frame);
    };
    act(removeTicket);
    expect(within(panel).queryByText("It loops after sign-in.")).not.toBeInTheDocument();
    expect(client.getQueryData(factoryKeys.ticket(PROJECT_ID, TICKET_ID))).toBeUndefined();
    expect(activity).toBeUndefined();
    expect(within(panel).queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(within(panel).queryByDisplayValue("Pending title draft")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(client.getQueryState(factoryKeys.ticket(PROJECT_ID, TICKET_ID))?.status).toBe("error"),
    );
    expect(activity).toBeUndefined();
    expect(within(panel).queryByText("Seen on staging too.")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(detailReads).toBe(3));
    act(removeTicket);
    await act(async () => {
      finishRetry([200, ticket()]);
    });
    expect(within(panel).getByRole("alert")).toBeInTheDocument();
    expect(client.getQueryData(factoryKeys.ticket(PROJECT_ID, TICKET_ID))).toBeUndefined();
    expect(activity).toBeUndefined();
    expect(within(panel).queryByText("Seen on staging too.")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    await within(panel).findByText("Seen on staging too.");
    expect(activity).toBeDefined();
    expect(vi.mocked(watchTicketActivity).mock.calls.length).toBe(registrations + 1);
    expect(within(panel).queryByDisplayValue("Pending title draft")).toBeNull();
    expect(within(panel).queryByRole("textbox", { name: "Title" })).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Edit" }));
    expect(within(panel).getByRole("textbox", { name: "Title" })).toHaveValue(
      "Fix the login redirect",
    );
    expect(within(panel).getByRole("textbox", { name: "Description" })).toHaveValue(
      "It loops after sign-in.",
    );
  });

  it("purges a revoked ticket whose first detail read is still pending", async () => {
    const emitFrame = captureSessionFrames();
    let finishDetail!: (reply: Reply) => void;
    let reads = 0;
    serve({
      owned: true,
      level: LEVEL_READ,
      override: (method, path) => {
        if (method === "GET" && path === `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`) {
          reads += 1;
          return new Promise<Reply>((resolve) => {
            finishDetail = resolve;
          });
        }
        return undefined;
      },
    });
    const client = renderHome(true, "/projects/Payments", { push: true });
    const panel = await openTicketCard();
    await waitFor(() => expect(reads).toBe(1));
    expect(within(panel).getByLabelText("Loading ticket")).toBeInTheDocument();
    act(() => {
      emitFrame({
        type: "ticket_removed",
        project_id: PROJECT_ID,
        ticket_id: TICKET_ID,
      });
    });
    await within(panel).findByRole("alert");
    await act(async () => {
      finishDetail([200, ticket()]);
    });
    expect(client.getQueryData(factoryKeys.ticket(PROJECT_ID, TICKET_ID))).toBeUndefined();
    expect(within(panel).queryByText("It loops after sign-in.")).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Close ticket" }));
    const reopened = await openTicketCard();
    await waitFor(() => expect(reads).toBe(2));
    expect(within(reopened).getByLabelText("Loading ticket")).toBeInTheDocument();
    expect(within(reopened).queryByText("It loops after sign-in.")).not.toBeInTheDocument();
    await act(async () => {
      finishDetail([200, ticket()]);
    });
    expect(await within(reopened).findByText("It loops after sign-in.")).toBeInTheDocument();
  });

  it("shows a Viewer the board and the ticket read-only, and marks what they read", async () => {
    const recorded = serve({ owned: false, level: LEVEL_READ });
    renderHome(true);
    expect(await screen.findByRole("link", { name: /Fix the login redirect/ })).toHaveTextContent(
      "Unread",
    );
    const panel = await openTicketCard();
    expect(await within(panel).findByText("Seen on staging too.")).toBeInTheDocument();
    expect(within(panel).getByText("It loops after sign-in.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /New ticket/ })).toBeNull();
    expect(within(panel).queryByRole("textbox", { name: "Comment" })).toBeNull();
    expect(within(panel).queryByRole("combobox", { name: "Stage" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Edit" })).toBeNull();
    await waitFor(() =>
      expect(recorded).toContainEqual({
        method: "POST",
        path: `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}/seen`,
        body: { position: 1 },
      }),
    );
    expect(recorded.filter((request) => request.method !== "GET").map((r) => r.path)).toEqual([
      `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}/seen`,
    ]);
    // Reading it clears its card's unread dot.
    const lane = screen.getByRole("region", { name: "Open" });
    await waitFor(() =>
      expect(
        within(lane).getByRole("link", { name: /Fix the login redirect/ }),
      ).not.toHaveTextContent("Unread"),
    );
  });

  it.each([
    { name: "Editor", owned: false, level: LEVEL_EDIT },
    { name: "Manager", owned: false, level: LEVEL_MANAGE },
    { name: "owner", owned: true, level: LEVEL_MANAGE },
  ])("lets the $name file a ticket and comment on it", async ({ owned, level }) => {
    let postedComment: string | null = null;
    const recorded = serve({
      owned,
      level,
      override: (method, path, body) => {
        if (method === "POST" && path.endsWith("/comments"))
          postedComment = (body as { text: string }).text;
        if (
          method === "GET" &&
          path === `/v1/projects/${PROJECT_ID}/tickets/${NEW_TICKET_ID}/events`
        )
          return [
            200,
            {
              data:
                postedComment === null
                  ? []
                  : [
                      {
                        ...events[1],
                        ticket_id: NEW_TICKET_ID,
                        payload: { text: postedComment, audience: "human" },
                      },
                    ],
              next_cursor: null,
            },
          ];
        return undefined;
      },
    });
    renderHome(true);
    fireEvent.click(await screen.findByRole("button", { name: /New ticket/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "Add an audit log" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "Record who changed what." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create ticket" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(`ticket=${NEW_TICKET_ID}`),
    );
    expect(recorded).toContainEqual({
      method: "POST",
      path: `/v1/projects/${PROJECT_ID}/tickets`,
      body: { title: "Add an audit log", description: "Record who changed what." },
    });

    const panel = await screen.findByTestId("factory-ticket-panel");
    fireEvent.change(await within(panel).findByRole("textbox", { name: "Comment" }), {
      target: { value: "Starting on this." },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(recorded).toContainEqual({
        method: "POST",
        path: `/v1/projects/${PROJECT_ID}/tickets/${NEW_TICKET_ID}/comments`,
        body: { text: "Starting on this." },
      }),
    );
    await waitFor(() =>
      expect(within(panel).getByRole("textbox", { name: "Comment" })).toHaveValue(""),
    );
    expect(await within(panel).findByText("Starting on this.")).toBeInTheDocument();
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it.each(["leave", "reopen", "edit"])(
    "handles a closed creation response after %s",
    async (action) => {
      let complete!: (reply: Reply) => void;
      const recorded = serve({
        owned: true,
        level: LEVEL_EDIT,
        override: (method, path) =>
          method === "POST" && path.endsWith("/tickets")
            ? new Promise<Reply>((resolve) => {
                complete = resolve;
              })
            : undefined,
      });
      renderHome(true);
      fireEvent.click(await screen.findByRole("button", { name: /New ticket/ }));
      fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
        target: { value: "Slow creation" },
      });
      fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
        target: { value: "Keep this description" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create ticket" }));
      await screen.findByRole("button", { name: "Creating…" });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      if (action === "leave") fireEvent.click(screen.getByRole("link", { name: "Leave project" }));
      else {
        fireEvent.click(screen.getByRole("button", { name: /New ticket/ }));
        expect(screen.getByRole("button", { name: "Creating…" })).toBeDisabled();
        fireEvent.submit(screen.getByRole("textbox", { name: "Title" }).closest("form")!);
        expect(
          recorded.filter(
            (request) => request.method === "POST" && request.path.endsWith("/tickets"),
          ),
        ).toHaveLength(1);
        if (action === "edit")
          fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
            target: { value: "Different draft" },
          });
      }
      await act(async () => {
        complete([200, ticket({ id: NEW_TICKET_ID })]);
      });
      if (action === "leave")
        expect(screen.getByTestId("location")).toHaveTextContent(/^\/elsewhere$/);
      else {
        expect(screen.getByTestId("location")).toHaveTextContent(/^\/projects\/Payments$/);
        expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue(
          action === "edit" ? "Different draft" : "",
        );
        expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue(
          action === "edit" ? "Keep this description" : "",
        );
      }
    },
  );

  it("shows a write the server refuses as an inline error", async () => {
    const recorded = serve({
      owned: false,
      level: LEVEL_EDIT,
      override: (method, path, body) =>
        method === "POST" && (path.endsWith("/comments") || path.endsWith("/tickets"))
          ? [
              403,
              {
                error: {
                  code: "forbidden",
                  message: path.endsWith("/tickets")
                    ? "Ticket creation was refused"
                    : "This needs Editor access to the project",
                },
              },
            ]
          : method === "PATCH"
            ? [
                409,
                {
                  error: {
                    code: "conflict",
                    message: (body as { stage_id?: string }).stage_id
                      ? "Stage change was refused"
                      : "This ticket has reached its activity limit",
                  },
                },
              ]
            : undefined,
    });
    renderHome(true);
    fireEvent.click(await screen.findByRole("button", { name: /New ticket/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "Refused ticket" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "Keep this creation draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create ticket" }));
    expect(
      await within(screen.getByRole("dialog", { name: "New ticket" })).findByRole("alert"),
    ).toHaveTextContent("You can't do this: Ticket creation was refused");
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Refused ticket");
    expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue(
      "Keep this creation draft",
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const panel = await openTicketCard();
    fireEvent.change(await within(panel).findByRole("textbox", { name: "Comment" }), {
      target: { value: "Can I still comment?" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Comment" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "You can't do this: This needs Editor access to the project",
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Edit" }));
    fireEvent.change(within(panel).getByRole("textbox", { name: "Title" }), {
      target: { value: "Keep my edit" },
    });
    fireEvent.change(within(panel).getByRole("textbox", { name: "Description" }), {
      target: { value: "Keep my description" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    expect(
      await within(panel).findByText("Not saved: This ticket has reached its activity limit"),
    ).toHaveAttribute("role", "alert");
    await waitFor(() => expect(within(panel).getByRole("button", { name: "Save" })).toBeEnabled());
    expect(recorded).toContainEqual({
      method: "PATCH",
      path: `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`,
      body: { title: "Keep my edit", description: "Keep my description" },
    });
    expect(within(panel).getByRole("textbox", { name: "Title" })).toHaveValue("Keep my edit");
    expect(within(panel).getByRole("textbox", { name: "Description" })).toHaveValue(
      "Keep my description",
    );
    // The draft survives the refusal.
    expect(within(panel).getByRole("textbox", { name: "Comment" })).toHaveValue(
      "Can I still comment?",
    );

    fireEvent.keyDown(within(panel).getByRole("combobox", { name: "Stage" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    await waitFor(() =>
      expect(
        within(panel)
          .getAllByRole("alert")
          .map((alert) => alert.textContent),
      ).toContain("Not saved: Stage change was refused"),
    );
    expect(recorded).toContainEqual({
      method: "PATCH",
      path: `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`,
      body: { stage_id: "done" },
    });
    expect(within(panel).getByRole("combobox", { name: "Stage" })).toHaveTextContent("Open");
    expect(within(panel).getByRole("combobox", { name: "Stage" })).toBeEnabled();
    expect(screen.getByTestId("factory-ticket-board")).toBeInTheDocument();
  });
});

describe("Factory board cursor and draft handling", () => {
  it("refuses shared projects with the same name across pages", async () => {
    const recorded = serve({
      owned: false,
      level: LEVEL_EDIT,
      override: (_method, path, _body, url) => {
        if (path !== "/v1/factory/shared-projects") return;
        return [
          200,
          {
            data: [
              { id: url.searchParams.has("after") ? NEW_TICKET_ID : PROJECT_ID, name: "Payments" },
            ],
            next_cursor: url.searchParams.has("after") ? null : "next",
          },
        ];
      },
    });
    renderHome(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "More than one shared project has this name",
    );
    expect(screen.queryByTestId("factory-ticket-board")).toBeNull();
    expect(screen.queryByRole("button", { name: "New ticket" })).toBeNull();
    expect(
      recorded.some(
        (request) => request.path.includes("/tickets") || request.path.endsWith("/factory"),
      ),
    ).toBe(false);
  });

  it("offers New session in the New ticket split menu", async () => {
    serve({ owned: true, level: LEVEL_EDIT });
    renderHome(true);
    expect(await screen.findByRole("button", { name: "New ticket" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
    const create = screen.getByRole("button", { name: "New ticket" });
    fireEvent.click(create);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(create).toHaveFocus());
    fireEvent.keyDown(screen.getByRole("button", { name: "More create options" }), {
      key: "ArrowDown",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "New session" }));
    expect(await screen.findByTestId("project-floating-composer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close new session composer" }));
    expect(screen.queryByTestId("project-floating-composer")).toBeNull();
  });

  it.each([
    { level: LEVEL_EDIT, factory: false },
    { level: LEVEL_READ, factory: true },
  ])(
    "prevents session filing from a shared board (level=$level, factory=$factory)",
    async ({ level, factory }) => {
      const recorded = serve({ owned: false, level });
      useProjectComposerStore.getState().setOpen(true);
      renderHome(factory, undefined, { factoryAvailable: true });
      expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
      expect(screen.queryByTestId("project-floating-composer")).toBeNull();
      expect(await screen.findByTestId("factory-ticket-board")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "More create options" })).toBeNull();
      expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
      expect(screen.queryByTestId("project-floating-composer")).toBeNull();
      if (level === LEVEL_EDIT) {
        fireEvent.click(screen.getByRole("button", { name: "New ticket" }));
        expect(await screen.findByRole("dialog", { name: "New ticket" })).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      } else expect(screen.queryByRole("button", { name: "New ticket" })).toBeNull();
      expect(recorded.filter(({ method }) => method !== "GET")).toEqual([]);
      expect(screen.queryByTestId("sessions-board")).toBeNull();
    },
  );

  it("allows personal filing only after a shared-name lookup confirms no match", async () => {
    let finish!: (reply: Reply) => void;
    const response = new Promise<Reply>((resolve) => {
      finish = resolve;
    });
    let failed = false;
    serve({
      owned: false,
      level: LEVEL_READ,
      override: (_method, path) => {
        if (path === "/v1/factory/shared-projects") return failed ? [500, {}] : response;
        return undefined;
      },
    });
    const client = renderHome(true);
    await waitFor(() =>
      expect(client.getQueryState(["factory-shared-project", "Payments"])?.fetchStatus).toBe(
        "fetching",
      ),
    );
    expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
    await act(async () => {
      finish([200, { data: [], next_cursor: null }]);
    });
    fireEvent.click(await screen.findByRole("button", { name: "New session" }));
    expect(screen.getByTestId("project-floating-composer")).toBeInTheDocument();
    failed = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["factory-shared-project", "Payments"] });
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "New session" })).toBeNull());
    expect(screen.queryByTestId("project-floating-composer")).toBeNull();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn’t load this project’s board.",
    );
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "New session" })).toBeInTheDocument();
    expect(screen.getByTestId("project-floating-composer")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("finds a shared project beyond the first page", async () => {
    const recorded = serve({
      owned: false,
      level: LEVEL_READ,
      override: (_method, path, _body, url) => {
        if (path !== "/v1/factory/shared-projects") return;
        return [
          200,
          url.searchParams.has("after")
            ? { data: [{ id: PROJECT_ID, name: "Payments" }], next_cursor: null }
            : { data: [], next_cursor: "shared-next" },
        ];
      },
    });
    renderHome(true);
    expect(await screen.findByTestId("factory-ticket-board")).toBeInTheDocument();
    expect(recorded.map((request) => request.path)).toContain(
      "/v1/factory/shared-projects?after=shared-next&limit=200",
    );
  });

  it("restores ticket detail controls after an initial request failure and retry", async () => {
    let unavailable = true;
    const recorded = serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (method, path) =>
        method === "GET" &&
        path === `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}` &&
        unavailable
          ? [500, {}]
          : undefined,
    });
    renderHome(true);
    const panel = await openTicketCard();
    expect(await within(panel).findByRole("alert")).toHaveTextContent("Couldn’t load this ticket.");
    expect(within(panel).queryByRole("button", { name: "Edit" })).toBeNull();
    unavailable = false;
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(await within(panel).findByRole("button", { name: "Edit" })).toBeEnabled();
    expect(within(panel).getByRole("combobox", { name: "Stage" })).toHaveTextContent("Open");
    expect(within(panel).getByRole("textbox", { name: "Comment" })).toBeInTheDocument();
    expect(
      recorded.filter(
        ({ method, path }) =>
          method === "GET" && path === `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`,
      ),
    ).toHaveLength(2);
  });

  it("shows settings failures with retry instead of the sessions fallback", async () => {
    let unavailable = true;
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (_method, path) =>
        path.endsWith("/factory") && unavailable
          ? [500, { error: { message: "Unavailable" } }]
          : undefined,
    });
    renderHome(true);
    act(() => useProjectComposerStore.getState().setOpen(true));
    expect(await screen.findByTestId("project-floating-composer")).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load");
    expect(screen.getByTestId("project-floating-composer")).toBeInTheDocument();
    expect(screen.queryByTestId("sessions-board")).toBeNull();
    unavailable = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("factory-ticket-board")).toBeInTheDocument();
  });

  it("retries the displayed settings failure despite a failed projects background refresh", async () => {
    let settingsUnavailable = true;
    let projectsUnavailable = false;
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (_method, path) => {
        if (
          (path.endsWith("/factory") && settingsUnavailable) ||
          (path === "/v1/sessions/projects" && projectsUnavailable)
        )
          return [500, {}];
        return undefined;
      },
    });
    const client = renderHome(true);
    await screen.findByRole("alert");
    projectsUnavailable = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["projects"] });
    });
    settingsUnavailable = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("factory-ticket-board")).toBeInTheDocument();
  });

  it("stops shared project paging when a cursor repeats", async () => {
    const recorded = serve({
      owned: false,
      level: LEVEL_READ,
      override: (_method, path) =>
        path === "/v1/factory/shared-projects"
          ? [200, { data: [], next_cursor: "repeat" }]
          : undefined,
    });
    renderHome(true);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load");
    expect(
      recorded.filter(({ path }) => path.startsWith("/v1/factory/shared-projects")),
    ).toHaveLength(2);
  });

  it("preserves text typed while a previous comment is posting", async () => {
    let complete!: (reply: Reply) => void;
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (method, path) =>
        method === "POST" && path.endsWith("/comments")
          ? new Promise<Reply>((resolve) => {
              complete = resolve;
            })
          : undefined,
    });
    renderHome(true);
    const panel = await openTicketCard();
    const draft = await within(panel).findByRole("textbox", { name: "Comment" });
    fireEvent.change(draft, { target: { value: "First comment" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Comment" }));
    await screen.findByRole("button", { name: "Posting…" });
    fireEvent.change(draft, { target: { value: "Next unsent comment" } });
    await act(async () => {
      complete([200, {}]);
    });
    await screen.findByRole("button", { name: "Comment" });
    expect(draft).toHaveValue("Next unsent comment");
  });

  it("keeps a title draft through a stage change and saves it", async () => {
    let current = ticket();
    const recorded = serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (method, path, body, url) => {
        if (path === `/v1/projects/${PROJECT_ID}/tickets` && method === "GET")
          return [
            200,
            {
              data: url.searchParams.get("stage_id") === current.stage_id ? [current] : [],
              next_cursor: null,
            },
          ];
        if (path !== `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`) return;
        if (method === "PATCH") current = { ...current, ...(body as object) };
        return [200, current];
      },
    });
    renderHome(true);
    const panel = await openTicketCard();
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
    expect(within(panel).getByRole("textbox", { name: "Title" }).closest("header")).not.toBeNull();
    fireEvent.change(within(panel).getByRole("textbox", { name: "Title" }), {
      target: { value: "Keep my title draft" },
    });
    fireEvent.keyDown(within(panel).getByRole("combobox", { name: "Stage" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    await waitFor(() =>
      expect(within(panel).getByRole("combobox", { name: "Stage" })).toHaveTextContent("Done"),
    );
    expect(within(panel).getByRole("textbox", { name: "Title" })).toHaveValue(
      "Keep my title draft",
    );
    const save = within(panel).getByRole("button", { name: "Save" });
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(within(panel).queryByRole("textbox", { name: "Title" })).toBeNull());
    await waitFor(() => expect(within(panel).getByRole("button", { name: "Edit" })).toHaveFocus());
    expect(recorded).toContainEqual({
      method: "PATCH",
      path: `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`,
      body: { title: "Keep my title draft", description: "It loops after sign-in." },
    });
    expect(
      await within(panel).findByRole("heading", { name: "Keep my title draft" }),
    ).toBeInTheDocument();
    expect(
      await within(screen.getByRole("region", { name: "Done" })).findByRole("link", {
        name: /Keep my title draft/,
      }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Open" })).queryByRole("link", {
        name: /Keep my title draft|Fix the login redirect/,
      }),
    ).toBeNull();
  });

  it("pages linked sessions without dropping the earlier links", async () => {
    let unavailable = true;
    let moreUnavailable = true;
    const recorded = serve({
      owned: false,
      level: LEVEL_READ,
      override: (_method, path, _body, url) => {
        if (!path.endsWith("/sessions")) return;
        if (unavailable || (url.searchParams.has("after") && moreUnavailable)) return [500, {}];
        return [
          200,
          url.searchParams.has("after")
            ? {
                data: [{ session_id: "second-session", involvement: "Second session" }],
                next_cursor: null,
              }
            : {
                data: [{ session_id: "first-session", involvement: "First session" }],
                next_cursor: "sessions-next",
              },
        ];
      },
    });
    renderHome(true);
    const panel = await openTicketCard();
    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "Couldn’t load linked sessions",
    );
    unavailable = false;
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(await within(panel).findByRole("link", { name: "First session" })).toHaveAttribute(
      "href",
      "/c/first-session",
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Load more linked sessions" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "Couldn’t load more linked sessions",
    );
    expect(within(panel).getByRole("link", { name: "First session" })).toBeInTheDocument();
    moreUnavailable = false;
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(await within(panel).findByRole("link", { name: "Second session" })).toHaveAttribute(
      "href",
      "/c/second-session",
    );
    expect(within(panel).getByRole("link", { name: "First session" })).toBeInTheDocument();
    expect(recorded.map((request) => request.path)).toContain(
      `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}/sessions?after=sessions-next&limit=50`,
    );
  });

  it("searches tickets and follows the server search cursor", async () => {
    let failed = true;
    let moreFailed = true;
    let complete!: (reply: Reply) => void;
    const recorded = serve({
      owned: true,
      level: LEVEL_READ,
      override: (_method, path, _body, url) => {
        if (!path.endsWith("/tickets/search")) return;
        if (failed)
          return new Promise<Reply>((resolve) => {
            complete = resolve;
          });
        if (!url.searchParams.has("after")) return [200, { data: [], next_cursor: "search-start" }];
        if (url.searchParams.get("after") === "search-next" && moreFailed) return [500, {}];
        return [
          200,
          url.searchParams.get("after") === "search-next"
            ? {
                data: [ticket({ id: NEW_TICKET_ID, title: "Other login redirect" })],
                next_cursor: null,
              }
            : {
                data: [
                  ticket(),
                  ticket({
                    id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    stage_id: "removed",
                    title: "Hidden login redirect",
                  }),
                ],
                next_cursor: "search-next",
              },
        ];
      },
    });
    renderHome(true);
    await screen.findByTestId("factory-ticket-board");
    act(() => useProjectBoardSearchStore.getState().setQuery("login redirect"));
    await screen.findByText("Searching…");
    expect(screen.queryByText("No matching tickets")).toBeNull();
    await act(async () => {
      complete([500, {}]);
    });
    await screen.findByText("Couldn’t search tickets.");
    expect(screen.queryByText("No matching tickets")).toBeNull();
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const more = await screen.findByRole("button", { name: "Search more tickets" });
    expect(screen.getByText("0+ matching tickets")).toBeInTheDocument();
    expect(screen.getAllByText("No matching tickets yet")).toHaveLength(2);
    expect(screen.queryByText("No matching tickets")).toBeNull();
    fireEvent.click(more);
    expect(await screen.findByText("1+ matching tickets")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Hidden login redirect/ })).toBeNull();
    act(() => useProjectComposerStore.getState().setOpen(true));
    expect(more.parentElement).toHaveStyle({ paddingBottom: "10rem" });
    expect(
      (screen.getByTestId("factory-lane-open").lastElementChild as HTMLElement).style.paddingBottom,
    ).toBe("");
    fireEvent.click(await screen.findByRole("button", { name: "Search more tickets" }));
    await screen.findByText("Couldn’t search tickets.");
    expect(screen.getByRole("link", { name: /Fix the login redirect/ })).toBeInTheDocument();
    moreFailed = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: /Other login redirect/ })).toBeInTheDocument();
    expect(screen.queryByText("No matching tickets yet")).toBeNull();
    expect(
      within(screen.getByRole("region", { name: "Done" })).getByText("No matching tickets"),
    ).toBeInTheDocument();
    expect(recorded.map((request) => request.path)).toContain(
      `/v1/projects/${PROJECT_ID}/tickets/search?q=login+redirect&after=search-next`,
    );
  });
});

describe("Factory board background refresh", () => {
  it.each([
    { resource: "settings", owned: true },
    { resource: "projects", owned: true },
    { resource: "settings", owned: false },
    { resource: "projects", owned: false },
    { resource: "shared", owned: false },
  ] as const)(
    "preserves a comment draft on a transient $resource failure (owned=$owned)",
    async ({ resource, owned }) => {
      let unavailable = false;
      const resourceQuery = {
        settings: {
          path: `/v1/projects/${PROJECT_ID}/factory`,
          key: factoryKeys.settings(PROJECT_ID),
        },
        shared: { path: "/v1/factory/shared-projects", key: ["factory-shared-project"] },
        projects: { path: "/v1/sessions/projects", key: ["projects"] },
      }[resource];
      serve({
        owned,
        level: LEVEL_EDIT,
        override: (_method, path) =>
          unavailable && path === resourceQuery.path
            ? [500, { error: { message: "Temporarily unavailable" } }]
            : undefined,
      });
      const client = renderHome(true);
      const panel = await openTicketCard();
      const draft = await within(panel).findByRole("textbox", { name: "Comment" });
      fireEvent.change(draft, { target: { value: "Keep this unsent comment" } });
      unavailable = true;
      await act(async () => {
        await client.invalidateQueries({
          queryKey: resourceQuery.key,
        });
      });
      expect(screen.getByRole("textbox", { name: "Comment" })).toBe(draft);
      expect(draft).toHaveValue("Keep this unsent comment");
    },
  );

  it.each([403, 404])("removes the board when settings refetch returns %s", async (status) => {
    let denied = false;
    serve({
      owned: true,
      level: LEVEL_EDIT,
      override: (_method, path) =>
        denied && path.endsWith("/factory")
          ? [status, { error: { message: "No access" } }]
          : undefined,
    });
    const client = renderHome(true, undefined, { client: new QueryClient() });
    await openTicketCard();
    denied = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: factoryKeys.settings(PROJECT_ID) });
    });
    await waitFor(() => expect(screen.queryByTestId("factory-ticket-board")).toBeNull());
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    if (status === 404) expect(screen.getByTestId("sessions-board")).toBeInTheDocument();
    else expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});

describe("Factory board groups", () => {
  const PROJECT = `/v1/projects/${PROJECT_ID}`;
  const STAGE_IDS = ["open", "done"];
  const hexId = (seed: number) => seed.toString(16).padStart(32, "a");

  // Opaque cursors bound to one cell or one grouping, with characters a query must escape.
  const cellCursor = (group: string, cell: string, page: number | "") =>
    `cell/${group}/${cell}#${page}`;
  const laneCursor = (group: string, page: number | "") => `lanes/${group}#${page}`;
  const pageOf = (cursor: string, prefix: string) =>
    cursor.startsWith(prefix) ? Number(cursor.slice(prefix.length)) : Number.NaN;
  const cellPath = (stage: string, filter: string, value: string, after?: string) =>
    `${PROJECT}/tickets?${new URLSearchParams({
      stage_id: stage,
      [filter]: value,
      ...(after === undefined ? {} : { after }),
      limit: "10",
    })}`;

  /**
   * A server with ticket filters (unless *filters* says otherwise) that compares *groups*
   * exactly: *lanePages* is each lanes page, and `cells["<value>|<stage>"]` each page of a
   * cell. `capped` cells count as 100+.
   */
  function serveGroups({
    lanePages,
    cells = {},
    capped = [],
    filters = () => true,
    groups = () => ["assignee", "kind"],
    stages,
    override,
  }: {
    lanePages: TicketGroupLane[][];
    cells?: Record<string, ReturnType<typeof ticket>[][]>;
    capped?: string[];
    /** `null` leaves ticket_filters out, and `undefined` groups the list, as older servers do. */
    filters?: () => boolean | null;
    groups?: () => string[] | undefined;
    /** Stages in place of the default Open and Done. */
    stages?: { id: string; name: string; is_complete: boolean; outcome?: string | null }[];
    override?: (
      method: string,
      path: string,
      url: URL,
    ) => Reply | undefined | Promise<Reply | undefined>;
  }): Recorded[] {
    return serve({
      owned: true,
      level: LEVEL_READ,
      extraSettings: () => ({
        ticket_filters: filters() ?? undefined,
        ticket_filter_groups: groups(),
        ...(stages && { stages: { stages } }),
      }),
      override: async (method, path, _body, url) => {
        const fromTest = await override?.(method, path, url);
        if (fromTest) return fromTest;
        const group = url.searchParams.get("group");
        const after = url.searchParams.get("after");
        if (path === `${PROJECT}/tickets/lanes`) {
          const index = after === null ? 0 : pageOf(after, laneCursor(`${group}`, ""));
          if (Number.isNaN(index)) return [400, { error: { message: "Wrong lanes cursor" } }];
          const more = index + 1 < lanePages.length;
          const next_cursor = more ? laneCursor(`${group}`, index + 1) : null;
          return [200, { group, lanes: lanePages[index], has_more: more, next_cursor }];
        }
        if (path === `${PROJECT}/tickets/counts`) {
          const count = (value: string, id: string) =>
            capped.includes(`${value}|${id}`)
              ? { id, count: 100, more: true }
              : { id, count: (cells[`${value}|${id}`] ?? []).flat().length, more: false };
          const values = url.searchParams.getAll("value");
          const lanes = values.map((value) => ({
            value,
            stages: (stages?.map((stage) => stage.id) ?? STAGE_IDS).map((id) => count(value, id)),
          }));
          return [200, { group, lanes }];
        }
        const filter = ["owner", "assignee", "kind"].find((key) => url.searchParams.has(key));
        if (path !== `${PROJECT}/tickets` || filter === undefined) return undefined;
        const cell = `${url.searchParams.get(filter)}|${url.searchParams.get("stage_id")}`;
        const pages = cells[cell] ?? [[]];
        // Like the server, a cursor from another cell is refused.
        const index = after === null ? 0 : pageOf(after, cellCursor(filter, cell, ""));
        if (Number.isNaN(index)) return [400, { error: { message: "Wrong cell cursor" } }];
        const next_cursor = index + 1 < pages.length ? cellCursor(filter, cell, index + 1) : null;
        return [200, { object: "list", data: pages[index], next_cursor }];
      },
    });
  }

  async function chooseGroup(current: string, option: string) {
    fireEvent.keyDown(await screen.findByRole("button", { name: current }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
  }

  async function laneCell(lane: string, stage = "Open") {
    const section = await screen.findByRole("region", { name: `${lane} lane` });
    return within(section).findByRole("group", { name: stage });
  }

  function laneLabels() {
    return screen
      .getAllByTestId("factory-group-lane")
      .map((lane) => lane.getAttribute("aria-label"));
  }

  it("groups by the server's kind lanes and filters each cell by its exact kind and stage", async () => {
    let releaseCounts = () => {};
    const countsHeld = new Promise<void>((resolve) => {
      releaseCounts = resolve;
    });
    const recorded = serveGroups({
      lanePages: [
        [
          { value: "ux", name: "UX" },
          { value: "bug", name: "Bug" },
          { value: "none" },
          { value: "", no_value: true },
        ],
      ],
      cells: {
        // None of these is on the stage columns' first page, which holds only the login ticket.
        "ux|open": [[ticket({ id: hexId(2), title: "Polish the header" })]],
        "none|done": [[ticket({ id: hexId(3), title: "Kind called none", stage_id: "done" })]],
        "|open": [[ticket({ id: hexId(4), title: "Unlisted kind" })]],
        "bug|open": [[ticket()]],
      },
      capped: ["bug|open"],
      override: async (_method, path) => {
        if (path.endsWith("/tickets/counts")) await countsHeld;
        return undefined;
      },
    });
    renderHome(true);
    await screen.findByRole("link", { name: /Fix the login redirect/ });
    fireEvent.keyDown(screen.getByRole("button", { name: "Group tickets into lanes" }), {
      key: "ArrowDown",
    });
    // This server doesn't list Owner, as on a database that doesn't compare owner ids exactly.
    const options = await screen.findAllByRole("menuitemradio");
    expect(options.map((option) => option.textContent)).toEqual(["None", "Assignee", "Kind"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Kind" }));

    // Cells wait for their lane's counts: none is requested while the counts are outstanding.
    await waitFor(() =>
      expect(recorded.some(({ path }) => path.includes("/tickets/counts"))).toBe(true),
    );
    expect(await screen.findAllByLabelText("Loading Open")).toHaveLength(4);
    expect(recorded.filter(({ path }) => path.includes("kind="))).toEqual([]);
    releaseCounts();

    expect(
      await within(await laneCell("UX")).findByRole("link", { name: /Polish the header/ }),
    ).toBeInTheDocument();
    expect(laneLabels()).toEqual(["Bug lane", "none lane", "UX lane", "No kind lane"]);
    await within(await laneCell("none", "Done")).findByRole("link", { name: /Kind called none/ });
    await within(await laneCell("No kind")).findByRole("link", { name: /Unlisted kind/ });
    expect(await within(await laneCell("Bug")).findByText("100+")).toBeInTheDocument();
    await within(await laneCell("Bug")).findByRole("link", { name: /Fix the login redirect/ });
    // A cell the counts show empty says so without a request.
    expect(within(await laneCell("UX", "Done")).getByText("No tickets")).toBeInTheDocument();
    const bug = screen.getByRole("region", { name: "Bug lane" });
    expect(within(bug).getByRole("button", { name: /Bug/ })).toHaveTextContent("100+");
    expect(screen.queryByTestId("factory-ticket-board")).toBeNull();

    const paths = recorded.map(({ path }) => path);
    expect(paths).toContain(`${PROJECT}/tickets/lanes?group=kind`);
    expect(paths.filter((path) => path.includes("/tickets/counts"))).toEqual([
      `${PROJECT}/tickets/counts?group=kind&value=bug&value=none&value=ux&value=`,
    ]);
    const cellQueries = [
      "stage_id=done&kind=none",
      "stage_id=open&kind=",
      "stage_id=open&kind=bug",
      "stage_id=open&kind=ux",
    ];
    expect(paths.filter((path) => path.includes("kind=")).toSorted()).toEqual(
      cellQueries.map((query) => `${PROJECT}/tickets?${query}&limit=10`).toSorted(),
    );
  });

  it("marks grouped cards in a cancelled end stage as the stage columns do", async () => {
    serveGroups({
      lanePages: [[{ value: "bug", name: "Bug" }]],
      cells: { "bug|cancelled": [[ticket({ title: "Dropped bug", stage_id: "cancelled" })]] },
      stages: [
        { id: "open", name: "Open", is_complete: false, outcome: null },
        { id: "cancelled", name: "Cancelled", is_complete: true, outcome: "cancelled" },
      ],
    });
    renderHome(true);
    await chooseGroup("Group tickets into lanes", "Kind");
    const card = await within(await laneCell("Bug", "Cancelled")).findByRole("link", {
      name: /Dropped bug/,
    });
    expect(card).toHaveAttribute("data-cancelled");
  });

  it("pages each cell on its own and starts every cell again when the grouping changes", async () => {
    let nextPageDown = true;
    const recorded = serveGroups({
      lanePages: [
        [
          { value: "bug", name: "Bug" },
          { value: "ux", name: "UX" },
        ],
      ],
      cells: {
        "bug|open": [
          [ticket({ title: "First bug" })],
          [ticket({ id: hexId(5), title: "Second bug" })],
        ],
        "ux|open": [
          [ticket({ id: hexId(6), title: "First UX" })],
          [ticket({ id: hexId(7), title: "Second UX" })],
        ],
        // A page can come back empty while the cell has more.
        "ux|done": [[], [ticket({ id: hexId(10), title: "Finished UX", stage_id: "done" })]],
      },
      override: (_method, path, url) =>
        nextPageDown &&
        path.endsWith("/tickets") &&
        url.searchParams.get("after") === cellCursor("kind", "bug|open", 1)
          ? [500, { error: { message: "Temporarily unavailable" } }]
          : undefined,
    });
    // Retries on, as in the app, without delay here.
    const client = renderHome(true, undefined, {
      client: new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } }),
    });
    await chooseGroup("Group tickets into lanes", "Kind");
    const bug = await laneCell("Bug");
    const first = await within(bug).findByRole("link", { name: /First bug/ });
    // A failed next page keeps the cell's cards, and Try again resumes from the same cursor.
    fireEvent.click(within(bug).getByRole("button", { name: "Load more" }));
    expect(await within(bug).findByRole("alert")).toHaveTextContent("Couldn’t load more tickets.");
    expect(within(bug).getByRole("link", { name: /First bug/ })).toBe(first);
    // The failed page was retried automatically before the error showed.
    const failedPage = cellPath("open", "kind", "bug", cellCursor("kind", "bug|open", 1));
    expect(recorded.filter(({ path }) => path === failedPage)).toHaveLength(4);
    nextPageDown = false;
    fireEvent.click(within(bug).getByRole("button", { name: "Try again" }));
    expect(await within(bug).findByRole("link", { name: /Second bug/ })).toBeInTheDocument();
    expect(within(bug).getAllByTestId("factory-ticket-card")).toHaveLength(2);
    expect(within(bug).queryByRole("alert")).toBeNull();
    expect(within(bug).queryByRole("button", { name: "Load more" })).toBeNull();
    const ux = await laneCell("UX");
    expect(within(ux).getByRole("link", { name: /First UX/ })).toBeInTheDocument();
    expect(within(ux).queryByRole("link", { name: /Second UX/ })).toBeNull();
    expect(within(ux).getByRole("button", { name: "Load more" })).toBeInTheDocument();
    const paths = () => recorded.map(({ path }) => path);
    expect(paths()).toContain(cellPath("open", "kind", "bug", cellCursor("kind", "bug|open", 1)));
    expect(paths().filter((path) => path.includes("stage_id=open&kind=ux&after="))).toEqual([]);
    // The other cell pages with its own cursor; reusing Bug's would be refused.
    fireEvent.click(within(ux).getByRole("button", { name: "Load more" }));
    expect(await within(ux).findByRole("link", { name: /Second UX/ })).toBeInTheDocument();
    expect(paths()).toContain(cellPath("open", "kind", "ux", cellCursor("kind", "ux|open", 1)));
    const uxDone = await laneCell("UX", "Done");
    expect(within(uxDone).getByText("No tickets yet")).toBeInTheDocument();
    fireEvent.click(within(uxDone).getByRole("button", { name: "Load more" }));
    expect(await within(uxDone).findByRole("link", { name: /Finished UX/ })).toBeInTheDocument();
    expect(within(uxDone).queryByText("No tickets yet")).toBeNull();

    await chooseGroup("Group: Kind", "None");
    await screen.findByTestId("factory-ticket-board");
    const grouped = { queryKey: [...factoryKeys.board(PROJECT_ID), "group"] };
    await waitFor(() => expect(client.getQueryCache().findAll(grouped)).toEqual([]));
    await chooseGroup("Group tickets into lanes", "Kind");
    const again = await laneCell("Bug");
    await within(again).findByRole("link", { name: /First bug/ });
    expect(within(again).queryByRole("link", { name: /Second bug/ })).toBeNull();
    expect(paths().filter((path) => path === cellPath("open", "kind", "bug"))).toHaveLength(2);
  });

  it("opens the first eight lanes and loads a later lane's counts and cells when opened", async () => {
    const roles: TicketGroupLane[] = Array.from({ length: 10 }, (_, index) => ({
      value: hexId(index),
      name: `Role ${String(index + 1).padStart(2, "0")}`,
    }));
    roles[1] = { ...roles[1], retired: true };
    // A value that names an Object property still starts collapsed past the eighth lane.
    roles[9] = { ...roles[9], value: "constructor" };
    const recorded = serveGroups({
      // The second page repeats the ninth lane, as a refetch over shifted pages can.
      lanePages: [roles.slice(0, 9), [roles[8], roles[9], { value: "", no_value: true }]],
      cells: { [`${hexId(8)}|open`]: [[ticket({ id: hexId(20), title: "Ninth role's ticket" })]] },
    });
    const client = renderHome(true);
    await chooseGroup("Group tickets into lanes", "Assignee");
    const ninth = await screen.findByRole("region", { name: "Role 09 lane" });
    expect(laneLabels()).toEqual(roles.slice(0, 9).map((role) => `${role.name} lane`));
    for (const role of roles.slice(0, 8)) {
      const lane = screen.getByRole("region", { name: `${role.name} lane` });
      expect(within(lane).getByRole("button", { name: /Role/ })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    }
    expect(
      within(screen.getByRole("region", { name: "Role 02 lane" })).getByText("Retired"),
    ).toBeInTheDocument();
    const toggle = within(ninth).getByRole("button", { name: /Role 09/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(ninth).queryByRole("group", { name: "Open" })).toBeNull();
    const paths = () => recorded.map(({ path }) => path);
    const counted = () => paths().filter((path) => path.includes("/tickets/counts"));
    const firstEight = roles.slice(0, 8).map((role) => `value=${role.value}`);
    await waitFor(() =>
      expect(counted()).toEqual([
        `${PROJECT}/tickets/counts?group=assignee&${firstEight.join("&")}`,
      ]),
    );
    expect(paths().filter((path) => path.includes(`assignee=${hexId(8)}`))).toEqual([]);

    // Closing one of the first lanes takes it out of the shared count, refreshes included.
    const firstLane = screen.getByRole("region", { name: "Role 01 lane" });
    fireEvent.click(within(firstLane).getByRole("button", { name: /Role 01/ }));
    const lastSeven = `${PROJECT}/tickets/counts?group=assignee&${firstEight.slice(1).join("&")}`;
    await waitFor(() => expect(counted()).toContain(lastSeven));
    await act(async () => {
      await client.invalidateQueries({ queryKey: factoryKeys.board(PROJECT_ID) });
    });
    expect(counted().filter((path) => path === lastSeven)).toHaveLength(2);
    expect(counted().filter((path) => path.includes(`value=${hexId(0)}`))).toHaveLength(1);

    fireEvent.click(toggle);
    await within(await laneCell("Role 09")).findByRole("link", { name: /Ninth role's ticket/ });
    expect(counted()).toContain(`${PROJECT}/tickets/counts?group=assignee&value=${hexId(8)}`);
    await waitFor(() => expect(toggle).toHaveTextContent("1"));

    fireEvent.click(screen.getByRole("button", { name: "Load more lanes" }));
    await screen.findByRole("region", { name: "No role lane" });
    expect(laneLabels()).toEqual([...roles.map((role) => `${role.name} lane`), "No role lane"]);
    expect(paths()).toContain(
      `${PROJECT}/tickets/lanes?${new URLSearchParams({ group: "assignee", after: laneCursor("assignee", 1) })}`,
    );
    for (const name of ["Role 10", "No role"]) {
      const lane = screen.getByRole("region", { name: `${name} lane` });
      expect(within(lane).getByRole("button", { name: new RegExp(name) })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
    }
    expect(screen.queryByRole("button", { name: "Load more lanes" })).toBeNull();
    expect(paths().filter((path) => path.includes("constructor"))).toEqual([]);
  });

  it("refreshes assignee lanes once when the Team renames or retires a role", async () => {
    const lanePages: TicketGroupLane[][] = [[{ value: hexId(1), name: "Reviewer" }]];
    const recorded = serveGroups({ lanePages });
    const client = renderHome(true);
    await chooseGroup("Group tickets into lanes", "Assignee");
    await screen.findByRole("region", { name: "Reviewer lane" });
    const lanesReads = () =>
      recorded.filter(({ path }) => path.startsWith(`${PROJECT}/tickets/lanes`)).length;
    const role = (name: string, retired: boolean, router = false) => ({
      id: hexId(1),
      name,
      is_lead: false,
      instructions: "",
      session_overrides: {},
      active_session_id: null,
      created_by_session_id: null,
      router,
      retired: retired ? { retired_at: 1_700_000_000, reason: "Done" } : null,
    });
    const writeRoles = (...data: ReturnType<typeof role>[]) =>
      act(() => {
        client.setQueryData(factoryKeys.identities(PROJECT_ID), {
          data,
          next_cursor: null,
          router_identity_id: null,
        });
      });
    // Opening the Team reads the roles; that alone doesn't reload the lanes.
    writeRoles(role("Reviewer", false));
    await act(async () => {});
    const before = lanesReads();
    // A rename and retirement, then the Team's refresh with the same roles and a router change.
    lanePages[0] = [{ value: hexId(1), name: "Lead reviewer", retired: true }];
    writeRoles(role("Lead reviewer", true));
    const lane = await screen.findByRole("region", { name: "Lead reviewer lane" });
    expect(within(lane).getByText("Retired")).toBeInTheDocument();
    writeRoles(role("Lead reviewer", true));
    writeRoles(role("Lead reviewer", true, true));
    await act(async () => {});
    expect(lanesReads()).toBe(before + 1);
    expect(screen.getByRole("button", { name: "Group: Assignee" })).toBeInTheDocument();
  });

  it("keeps each lane open or collapsed as it was when a refresh adds a lane", async () => {
    const roles: TicketGroupLane[] = Array.from({ length: 9 }, (_, index) => ({
      value: hexId(index + 1),
      name: `Role ${index + 1}`,
    }));
    const lanePages = [roles];
    const recorded = serveGroups({ lanePages });
    const client = renderHome(true);
    await chooseGroup("Group tickets into lanes", "Assignee");
    await screen.findByRole("region", { name: "Role 9 lane" });
    const expanded = (name: string) =>
      within(screen.getByRole("region", { name: `${name} lane` }))
        .getByRole("button", { name: new RegExp(name) })
        .getAttribute("aria-expanded");
    expect([expanded("Role 8"), expanded("Role 9")]).toEqual(["true", "false"]);

    // A new role sorts first, so the eighth lane moves to ninth place.
    lanePages[0] = [{ value: hexId(0), name: "Role 0" }, ...roles];
    await act(async () => {
      await client.invalidateQueries({ queryKey: factoryKeys.board(PROJECT_ID) });
    });
    await screen.findByRole("region", { name: "Role 0 lane" });
    expect([expanded("Role 0"), expanded("Role 8"), expanded("Role 9")]).toEqual([
      "true",
      "true",
      "false",
    ]);
    // The shared request still takes at most eight lanes; the one past it counts itself.
    await waitFor(() =>
      expect(recorded.map(({ path }) => path)).toContain(
        `${PROJECT}/tickets/counts?group=assignee&value=${hexId(8)}`,
      ),
    );
  });

  it.each([
    { filters: false, reported: "false" },
    { filters: null, reported: "omitted" },
  ])(
    "offers no grouping on a server without ticket filters (ticket_filters $reported)",
    async ({ filters }) => {
      const recorded = serveGroups({ lanePages: [[]], filters: () => filters });
      renderHome(true);
      await screen.findByRole("link", { name: /Fix the login redirect/ });
      expect(screen.queryByRole("button", { name: "Group tickets into lanes" })).toBeNull();
      const grouped = /\/tickets\/(lanes|counts)|[?&](owner|assignee|kind)=/;
      expect(recorded.filter(({ path }) => grouped.test(path))).toEqual([]);
    },
  );

  it.each(["lanes", "counts", "cell"] as const)(
    "drops Owner and returns to the stage columns when a %s request refuses it",
    async (refused) => {
      let exact = ["owner", "assignee", "kind"];
      const refuses = (path: string, url: URL) =>
        ({
          lanes: path.endsWith("/tickets/lanes"),
          counts: path.endsWith("/tickets/counts"),
          cell: path.endsWith("/tickets") && url.searchParams.has("owner"),
        })[refused];
      const message = "Filtering by owner isn't available on this database yet";
      const recorded = serveGroups({
        lanePages: [[{ value: "pat@example.com" }]],
        cells: { "pat@example.com|open": [[ticket({ title: "Pat's ticket" })]] },
        groups: () => exact,
        override: (_method, path, url) =>
          !exact.includes("owner") && refuses(path, url)
            ? [409, { error: { code: "conflict", message } }]
            : undefined,
      });
      // Retries on, as in the app: a refusal must not be retried before falling back.
      const client = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
      renderHome(true, undefined, { client });
      await screen.findByRole("link", { name: /Fix the login redirect/ });
      // The server stops comparing owners exactly while the board's settings still list Owner.
      exact = ["assignee", "kind"];
      await chooseGroup("Group tickets into lanes", "Owner");
      await waitFor(() => expect(screen.queryByTestId("factory-ticket-groups")).toBeNull());
      const refusals = recorded.filter(({ path }) =>
        refuses(path.split("?")[0], new URL(path, "http://localhost")),
      );
      expect(refusals).toHaveLength(1);
      const lane = await screen.findByRole("region", { name: "Open" });
      expect(
        within(lane).getByRole("link", { name: /Fix the login redirect/ }),
      ).toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("button", { name: "Group tickets into lanes" }), {
        key: "ArrowDown",
      });
      const options = await screen.findAllByRole("menuitemradio");
      expect(options.map((option) => option.textContent)).toEqual(["None", "Assignee", "Kind"]);
      fireEvent.keyDown(options[0], { key: "Escape" });

      // Owner comes back on a later settings read; the board stays on its stage columns.
      exact = ["owner", "assignee", "kind"];
      await act(async () => {
        await client.invalidateQueries({ queryKey: factoryKeys.settings(PROJECT_ID) });
      });
      fireEvent.keyDown(screen.getByRole("button", { name: "Group tickets into lanes" }), {
        key: "ArrowDown",
      });
      expect(await screen.findByRole("menuitemradio", { name: "Owner" })).toBeInTheDocument();
      expect(screen.queryByTestId("factory-ticket-groups")).toBeNull();
    },
  );

  it("keeps the chosen grouping through settings that omit the filter fields", async () => {
    let reported = true;
    serveGroups({
      lanePages: [[{ value: "bug", name: "Bug" }]],
      cells: { "bug|open": [[ticket()]] },
      filters: () => (reported ? true : null),
      groups: () => (reported ? ["assignee", "kind"] : undefined),
    });
    const client = renderHome(true);
    await chooseGroup("Group tickets into lanes", "Kind");
    await screen.findByTestId("factory-ticket-groups");
    // An older replica answers without the fields: the grouping is hidden, not forgotten.
    reported = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: factoryKeys.settings(PROJECT_ID) });
    });
    await waitFor(() => expect(screen.queryByTestId("factory-ticket-groups")).toBeNull());
    expect(screen.queryByRole("button", { name: /Group/ })).toBeNull();
    reported = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: factoryKeys.settings(PROJECT_ID) });
    });
    expect(await screen.findByTestId("factory-ticket-groups")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Group: Kind" })).toBeInTheDocument();
  });

  it("keeps a refused grouping and its error when the settings re-read fails", async () => {
    let exact = ["owner", "assignee", "kind"];
    let settingsDown = false;
    serveGroups({
      lanePages: [[{ value: "pat@example.com" }]],
      groups: () => exact,
      override: (_method, path) => {
        if (settingsDown && path.endsWith("/factory")) return [500, { error: { message: "Down" } }];
        return !exact.includes("owner") && path.endsWith("/tickets/lanes")
          ? [409, { error: { code: "conflict", message: "Owner isn't available" } }]
          : undefined;
      },
    });
    renderHome(true);
    await screen.findByRole("link", { name: /Fix the login redirect/ });
    exact = ["assignee", "kind"];
    settingsDown = true;
    await chooseGroup("Group tickets into lanes", "Owner");
    // Without fresh settings the board can't tell the grouping is gone, so it keeps it with
    // its error; None returns to the stage columns.
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load the lanes.");
    expect(screen.getByTestId("factory-ticket-groups")).toBeInTheDocument();
    await chooseGroup("Group: Owner", "None");
    expect(await screen.findByTestId("factory-ticket-board")).toBeInTheDocument();
  });

  it("re-reads settings once for a burst of refusals, discarding an older read", async () => {
    let exact = ["owner", "assignee", "kind"];
    let releaseStale = () => {};
    let holdNextSettings = false;
    let staleGroups: string[] | null = null;
    let staleAnswered = false;
    const recorded = serveGroups({
      lanePages: [[{ value: "pat@example.com" }, { value: "sam@example.com" }]],
      cells: Object.fromEntries(
        ["pat@example.com", "sam@example.com"].flatMap((owner) =>
          STAGE_IDS.map((stage) => [`${owner}|${stage}`, [[ticket({ stage_id: stage })]]]),
        ),
      ),
      groups: () => {
        // The held read answers with the groups it saw when it was sent.
        if (staleGroups === null) return exact;
        const seen = staleGroups;
        staleGroups = null;
        staleAnswered = true;
        return seen;
      },
      override: async (_method, path, url) => {
        if (path.endsWith("/factory") && holdNextSettings) {
          holdNextSettings = false;
          const seen = exact;
          await new Promise<void>((resolve) => {
            releaseStale = resolve;
          });
          staleGroups = seen;
          return undefined;
        }
        const ownerCell = path.endsWith("/tickets") && url.searchParams.has("owner");
        return !exact.includes("owner") && ownerCell
          ? [409, { error: { code: "conflict", message: "Owner isn't available" } }]
          : undefined;
      },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
    renderHome(true, undefined, { client });
    await screen.findByRole("link", { name: /Fix the login redirect/ });
    const settingsReads = () => recorded.filter(({ path }) => path === `${PROJECT}/factory`).length;
    // A settings read starts while Owner is still listed, and its answer is held.
    holdNextSettings = true;
    void client.invalidateQueries({ queryKey: factoryKeys.settings(PROJECT_ID) });
    await waitFor(() => expect(settingsReads()).toBe(2));
    exact = ["assignee", "kind"];
    // All four cells refuse Owner at once.
    await chooseGroup("Group tickets into lanes", "Owner");
    await waitFor(() => expect(screen.queryByTestId("factory-ticket-groups")).toBeNull());
    expect(recorded.filter(({ path }) => path.includes("owner="))).toHaveLength(4);
    expect(settingsReads()).toBe(3);
    // The older read finishes last, still listing Owner; its answer is discarded.
    releaseStale();
    await waitFor(() => expect(staleAnswered).toBe(true));
    // One more task lets the client read the held reply's body before the checks.
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(screen.queryByTestId("factory-ticket-groups")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "Group tickets into lanes" }), {
      key: "ArrowDown",
    });
    const options = await screen.findAllByRole("menuitemradio");
    expect(options.map((option) => option.textContent)).toEqual(["None", "Assignee", "Kind"]);
  });

  it("keeps each grouping's cursors to itself when switching straight between groupings", async () => {
    const recorded = serveGroups({
      lanePages: [[{ value: "shared", name: "Shared" }]],
      cells: {
        "shared|open": [
          [ticket({ title: "First shared" })],
          [ticket({ id: hexId(12), title: "Second shared" })],
        ],
      },
    });
    renderHome(true);
    await chooseGroup("Group tickets into lanes", "Kind");
    const byKind = await laneCell("Shared");
    await within(byKind).findByRole("link", { name: /First shared/ });
    fireEvent.click(within(byKind).getByRole("button", { name: "Load more" }));
    await within(byKind).findByRole("link", { name: /Second shared/ });
    // The same value and stage under another grouping starts from its own first page.
    await chooseGroup("Group: Kind", "Assignee");
    const byRole = await laneCell("Shared");
    await within(byRole).findByRole("link", { name: /First shared/ });
    expect(within(byRole).queryByRole("link", { name: /Second shared/ })).toBeNull();
    fireEvent.click(within(byRole).getByRole("button", { name: "Load more" }));
    expect(await within(byRole).findByRole("link", { name: /Second shared/ })).toBeInTheDocument();
    const paths = recorded.map(({ path }) => path);
    expect(paths).toContain(cellPath("open", "assignee", "shared"));
    expect(paths).toContain(
      cellPath("open", "assignee", "shared", cellCursor("assignee", "shared|open", 1)),
    );
  });

  it("keeps loaded lanes when the next lanes page fails, and retries it", async () => {
    let lanesDown = true;
    const recorded = serveGroups({
      lanePages: [[{ value: "bug", name: "Bug" }], [{ value: "ux", name: "UX" }]],
      override: (_method, path, url) =>
        lanesDown && path.endsWith("/tickets/lanes") && url.searchParams.has("after")
          ? [500, { error: { message: "Temporarily unavailable" } }]
          : undefined,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
    renderHome(true, undefined, { client });
    await chooseGroup("Group tickets into lanes", "Kind");
    await screen.findByRole("region", { name: "Bug lane" });
    fireEvent.click(screen.getByRole("button", { name: "Load more lanes" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t load more lanes.");
    expect(laneLabels()).toEqual(["Bug lane"]);
    const next = `${PROJECT}/tickets/lanes?${new URLSearchParams({ group: "kind", after: laneCursor("kind", 1) })}`;
    expect(recorded.filter(({ path }) => path === next)).toHaveLength(4);
    lanesDown = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "UX lane" })).toBeInTheDocument();
    expect(laneLabels()).toEqual(["Bug lane", "UX lane"]);
  });

  it("drops Owner when a later lane's own counts refuse it", async () => {
    let exact = ["owner", "assignee", "kind"];
    const owners = Array.from({ length: 9 }, (_, index) => ({
      value: `owner${index + 1}@example.com`,
    }));
    serveGroups({
      lanePages: [owners],
      groups: () => exact,
      override: (_method, path, url) =>
        !exact.includes("owner") &&
        path.endsWith("/tickets/counts") &&
        url.searchParams.getAll("value").length === 1
          ? [409, { error: { code: "conflict", message: "Owner isn't available" } }]
          : undefined,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
    renderHome(true, undefined, { client });
    await chooseGroup("Group tickets into lanes", "Owner");
    const ninth = await screen.findByRole("region", { name: "owner9@example.com lane" });
    exact = ["assignee", "kind"];
    fireEvent.click(within(ninth).getByRole("button", { name: /owner9/ }));
    await waitFor(() => expect(screen.queryByTestId("factory-ticket-groups")).toBeNull());
    expect(await screen.findByRole("region", { name: "Open" })).toBeInTheDocument();
  });

  it("shows a failed lane count with a retry and keeps the lane's tickets", async () => {
    let countsDown = true;
    const recorded = serveGroups({
      lanePages: [[{ value: "bug", name: "Bug" }]],
      cells: { "bug|open": [[ticket()]] },
      override: (_method, path) =>
        countsDown && path.endsWith("/tickets/counts")
          ? [500, { error: { message: "Temporarily unavailable" } }]
          : undefined,
    });
    // Retries on, as in the app: the server error is retried, here without delay, before it shows.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: 3, retryDelay: 0 } },
    });
    renderHome(true, undefined, { client });
    await chooseGroup("Group tickets into lanes", "Kind");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t load the lane counts.");
    const cell = await laneCell("Bug");
    expect(
      await within(cell).findByRole("link", { name: /Fix the login redirect/ }),
    ).toBeInTheDocument();
    // The counts were retried automatically before the error showed.
    expect(recorded.filter(({ path }) => path.includes("/tickets/counts"))).toHaveLength(4);
    countsDown = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    const bug = screen.getByRole("region", { name: "Bug lane" });
    await waitFor(() =>
      expect(within(bug).getByRole("button", { name: /Bug/ })).toHaveTextContent("1"),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers Owner where the server compares owner ids exactly, keeping each id's lane", async () => {
    const recorded = serveGroups({
      lanePages: [[{ value: "buildbot" }, { value: "BuildBot" }, { value: "", no_value: true }]],
      cells: {
        "BuildBot|open": [[ticket({ title: "Upper-case owner" })]],
        "buildbot|open": [[ticket({ id: hexId(9), title: "Lower-case owner" })]],
        "|open": [[ticket({ id: hexId(11), title: "Filed for no one" })]],
      },
      groups: () => ["kind", "owner", "assignee"],
    });
    renderHome(true);
    fireEvent.keyDown(await screen.findByRole("button", { name: "Group tickets into lanes" }), {
      key: "ArrowDown",
    });
    const options = await screen.findAllByRole("menuitemradio");
    expect(options.map((option) => option.textContent)).toEqual([
      "None",
      "Owner",
      "Assignee",
      "Kind",
    ]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Owner" }));
    const upper = await laneCell("BuildBot");
    expect(
      await within(upper).findByRole("link", { name: /Upper-case owner/ }),
    ).toBeInTheDocument();
    expect(
      await within(await laneCell("buildbot")).findByRole("link", { name: /Lower-case owner/ }),
    ).toBeInTheDocument();
    expect(within(upper).queryByRole("link", { name: /Lower-case owner/ })).toBeNull();
    expect(laneLabels()).toHaveLength(3);
    expect(laneLabels().at(-1)).toBe("No owner lane");
    const paths = recorded.map(({ path }) => path);
    for (const owner of ["BuildBot", "buildbot", ""])
      expect(paths).toContain(`${PROJECT}/tickets?stage_id=open&owner=${owner}&limit=10`);
    const counted = () => recorded.filter(({ path }) => path.includes("/tickets/counts"));
    await waitFor(() => expect(counted()).toHaveLength(1));
    const values = new URL(counted()[0].path, "http://localhost").searchParams.getAll("value");
    expect(values.toSorted()).toEqual(["", "BuildBot", "buildbot"].toSorted());
  });
});

describe("Factory board retained state", () => {
  it("keeps a legacy own project instead of selecting a shared project with the same name", async () => {
    const recorded = serve({
      owned: false,
      level: LEVEL_READ,
      override: (_method, path) =>
        path === "/v1/sessions/projects" ? [200, [{ id: null, name: "Payments" }]] : undefined,
    });
    renderHome(true);
    expect(await screen.findByTestId("sessions-board")).toBeInTheDocument();
    expect(factoryRequests(recorded)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(screen.getByTestId("project-floating-composer")).toBeInTheDocument();
  });

  it("keeps ticket cards readable when read markers fail", async () => {
    serve({
      owned: true,
      level: LEVEL_READ,
      override: (_method, path) => (path.endsWith("/read-state") ? [500, {}] : undefined),
    });
    renderHome(true);
    expect(await screen.findByRole("link", { name: /Fix the login redirect/ })).toBeInTheDocument();
  });

  it("pages lane tickets and markers with their shared cursor and retains both pages", async () => {
    let nextPageUnavailable = true;
    const recorded = serve({
      owned: true,
      level: LEVEL_READ,
      override: (_method, path, _body, url) => {
        if (url.searchParams.get("stage_id") !== "open") return undefined;
        const more = url.searchParams.has("after");
        const id = more ? NEW_TICKET_ID : TICKET_ID;
        if (path.endsWith("/tickets") && more && nextPageUnavailable) return [500, {}];
        if (path.endsWith("/tickets"))
          return [
            200,
            {
              data: [ticket({ id, title: more ? "Second card" : "First card" })],
              next_cursor: more ? null : "lane-next",
            },
          ];
        if (path.endsWith("/read-state"))
          return [
            200,
            { data: [{ ticket_id: id, unread: more }], next_cursor: more ? null : "lane-next" },
          ];
        return undefined;
      },
    });
    renderHome(true);
    const lane = await screen.findByRole("region", { name: "Open" });
    const first = await within(lane).findByRole("link", { name: /First card/ });
    expect(first).not.toHaveTextContent("Unread");
    fireEvent.click(within(lane).getByRole("button", { name: "Load more" }));
    expect(await within(lane).findByRole("alert")).toHaveTextContent("Couldn’t load more tickets.");
    expect(within(lane).getByRole("link", { name: /First card/ })).toBe(first);
    nextPageUnavailable = false;
    fireEvent.click(within(lane).getByRole("button", { name: "Try again" }));
    expect(await within(lane).findByRole("link", { name: /Second card/ })).toHaveTextContent(
      "Unread",
    );
    expect(within(lane).getByRole("link", { name: /First card/ })).toBe(first);
    expect(within(lane).queryByRole("button", { name: "Load more" })).toBeNull();
    expect(
      recorded.filter(
        ({ path }) =>
          path === `/v1/projects/${PROJECT_ID}/tickets?stage_id=open&after=lane-next&limit=50`,
      ),
    ).toHaveLength(2);
    for (const resource of ["tickets", "read-state"])
      expect(recorded.map(({ path }) => path)).toContain(
        `/v1/projects/${PROJECT_ID}/${resource}?stage_id=open&after=lane-next&limit=50`,
      );
  });

  it("keeps loaded cards on a failed lane refresh", async () => {
    let unavailable = false;
    serve({
      owned: true,
      level: LEVEL_READ,
      override: (_method, path) =>
        unavailable && path.endsWith("/tickets") ? [500, {}] : undefined,
    });
    const client = renderHome(true);
    const card = await screen.findByRole("link", { name: /Fix the login redirect/ });
    unavailable = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: factoryKeys.board(PROJECT_ID) });
    });
    expect(screen.getByRole("link", { name: /Fix the login redirect/ })).toBe(card);
  });

  it("ignores stale session-panel state on the Factory board and contains the composer in its board", async () => {
    serve({ owned: true, level: LEVEL_EDIT });
    renderHome(true, `/projects/Payments?session=old-session&ticket=${TICKET_ID}`);
    const panel = await screen.findByTestId("factory-ticket-panel");
    act(() => useProjectComposerStore.getState().setOpen(true));
    const composer = screen.getByTestId("project-floating-composer");
    expect(composer.parentElement?.parentElement).toContainElement(
      screen.getByTestId("factory-ticket-board"),
    );
    expect(composer.parentElement?.parentElement).not.toContainElement(panel);
    const lane = screen.getByTestId("factory-lane-open");
    expect(lane.lastElementChild).toHaveStyle({ paddingBottom: "10rem" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("location")).toHaveTextContent("?session=old-session");
    expect(screen.queryByTestId("factory-ticket-panel")).toBeNull();
  });

  it("keeps Escape inside a comment draft, and closes the panel when pressed outside text entry", async () => {
    serve({ owned: true, level: LEVEL_EDIT });
    renderHome(true);
    const panel = await openTicketCard();
    const draft = await within(panel).findByRole("textbox", { name: "Comment" });
    fireEvent.change(draft, { target: { value: "Keep this draft" } });
    fireEvent.keyDown(draft, { key: "Escape" });
    expect(draft).toHaveValue("Keep this draft");
    expect(screen.getByTestId("factory-ticket-panel")).toBe(panel);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("factory-ticket-panel")).toBeNull();
  });
});

describe("ticket update activity summaries", () => {
  it.each([
    { payload: { stage: { name: "Done" } }, expected: "moved it to Done" },
    {
      payload: { changes: { title: "New title", description: "More context" } },
      expected: "changed the title, description",
    },
    { payload: {}, expected: "updated the ticket" },
  ])("describes $expected", ({ payload, expected }) => {
    expect(eventSummary({ ...events[0], kind: "updated", payload })).toBe(expected);
  });
});

describe("Factory end stages", () => {
  // Merged and Cancelled end stages, with the ticket in Cancelled.
  function serveEndStages() {
    const project = `/v1/projects/${PROJECT_ID}`;
    const list = (data: unknown[]) => ({ object: "list", data, next_cursor: null });
    return serve({
      owned: true,
      level: LEVEL_MANAGE,
      override: (method, path, _body, url) => {
        const stage = url.searchParams.get("stage_id");
        if (path === `${project}/factory`) {
          const stages = [
            { id: "open", name: "Open", is_complete: false, outcome: null },
            { id: "merged", name: "Merged", is_complete: true, outcome: "done" },
            { id: "cancelled", name: "Cancelled", is_complete: true, outcome: "cancelled" },
          ];
          return [200, { stages: { stages }, permission_level: LEVEL_MANAGE }];
        }
        if (path === `${project}/tickets/summary`) {
          const counts = { open: 0, merged: 2, cancelled: 1 };
          return [
            200,
            { stages: Object.entries(counts).map(([id, count]) => ({ id, count, more: false })) },
          ];
        }
        if (path === `${project}/tickets` && method === "GET") {
          return [200, list(stage === "cancelled" ? [ticket({ stage_id: "cancelled" })] : [])];
        }
        if (path === `${project}/read-state`) return [200, list([])];
        if (path === `${project}/tickets/search`) return [200, list([])];
        if (path === `${project}/tickets/${TICKET_ID}` && method === "GET") {
          return [200, ticket({ stage_id: "cancelled" })];
        }
        return undefined;
      },
    });
  }

  it("folds several end stages into one Finished strip that opens and folds them together", async () => {
    const recorded = serveEndStages();
    renderHome(true);
    const strip = await screen.findByRole("button", { name: "Finished: 2 Merged, 1 Cancelled" });
    await waitFor(() => expect(strip).toHaveTextContent("3"));
    expect(screen.queryByRole("region", { name: "Merged" })).toBeNull();
    // Folded lanes read no tickets.
    const endLaneReads = () =>
      recorded.filter((request) => /stage_id=(merged|cancelled)/.test(request.path));
    expect(endLaneReads()).toEqual([]);

    fireEvent.click(strip);
    const cancelled = await screen.findByRole("region", { name: "Cancelled" });
    const card = await within(cancelled).findByRole("link", { name: /Fix the login redirect/ });
    expect(card).toHaveAttribute("data-cancelled");
    expect(card).toHaveTextContent("Cancelled");
    const merged = screen.getByRole("region", { name: "Merged" });
    // One control folds the group, and focus moves to it from the strip it replaced.
    const fold = within(merged).getByRole("button", { name: "Fold finished stages" });
    expect(screen.getAllByRole("button", { name: "Fold finished stages" })).toEqual([fold]);
    await waitFor(() => expect(fold).toHaveFocus());
    fireEvent.click(fold);
    expect(screen.queryByRole("region", { name: "Merged" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Cancelled" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: /^Finished:/ })).toHaveFocus());
  });

  it("shows every end lane while searching", async () => {
    serveEndStages();
    renderHome(true);
    await screen.findByRole("button", { name: /^Finished:/ });
    act(() => useProjectBoardSearchStore.setState({ query: "login" }));
    expect(await screen.findByRole("region", { name: "Merged" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Cancelled" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Finished:/ })).toBeNull();
  });

  it("lists end stages under Finish as and reopens a cancelled ticket", async () => {
    const recorded = serveEndStages();
    renderHome(true, `/projects/Payments?ticket=${TICKET_ID}`);
    const panel = await screen.findByTestId("factory-ticket-panel");
    const stage = await within(panel).findByRole("combobox", { name: "Stage" });
    fireEvent.keyDown(stage, { key: "ArrowDown" });
    const finish = await screen.findByRole("group", { name: "Finish as" });
    expect(
      within(finish)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Merged", "Cancelled"]);
    fireEvent.keyDown(await screen.findByRole("listbox"), { key: "Escape" });

    const reopen = within(panel).getByRole("button", { name: /Reopen/ });
    expect(reopen).toHaveAttribute("title", "Move back to Open");
    fireEvent.click(reopen);
    await waitFor(() =>
      expect(recorded).toContainEqual({
        method: "PATCH",
        path: `/v1/projects/${PROJECT_ID}/tickets/${TICKET_ID}`,
        body: { stage_id: "open" },
      }),
    );
  });
});
