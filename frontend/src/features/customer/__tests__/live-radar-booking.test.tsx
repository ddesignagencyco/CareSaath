import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@shared/i18n/messages";
import CustomerHome from "@/app/customer/(app)/page";
import CaregiverProfilePage from "@/app/customer/(app)/caregivers/[id]/page";
import { apiPath, json, mockFetch, renderWithProviders } from "@/test/utils";
import { address, caregiver, patient, router, signIn, STORAGE_KEY } from "./fixtures";

const nav = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/customer",
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ id: "cg1" }),
}));

vi.mock("@/features/customer/components/live-radar-map", () => ({
  LiveRadarMap: ({ onlineLabel, radiusLabel }: { onlineLabel: string; radiusLabel: string }) => (
    <div data-testid="live-radar-map">
      <span>{onlineLabel}</span>
      <span>{radiusLabel}</span>
    </div>
  ),
}));

beforeEach(() => {
  nav.replace.mockReset();
  nav.push.mockReset();
  signIn();
});

describe("unified home live radar + busy caregiver guard", { timeout: 15_000 }, () => {
  it("loads dynamic feeGuide, broadcasts from Home, and accepts an incoming counter-offer", async () => {
    const t = messages.en.customerA.emergency;
    let activeReq: unknown = null;

    const f = mockFetch(
      router({
        "GET /customer/bookings/active-guard": {
          hasUnpaidPayment: false,
          unpaidVisitId: null,
          blockedByLiveVisit: false,
          liveVisitId: null,
          liveBookingId: null,
          openCareRequest: null,
          blockingBooking: null,
          regularPlan: null,
        },
        "GET /customer/bookings": { items: [], total: 0, page: 1, limit: 50 },
        "GET /customer/addresses": [address],
        "GET /customer/patients": [patient],
        "GET /caregivers": { items: [caregiver], total: 1, page: 1, limit: 3 },
        "GET /caregivers/nearby": {
          items: [
            {
              ...caregiver,
              distanceMeters: 1200,
              etaMinutes: 4,
              availableNow: true,
              lat: 31.521,
              lng: 74.359,
            },
          ],
          total: 1,
          page: 1,
          limit: 50,
        },
        "GET /customer/care-requests/fee-guide": {
          specialty: "DOCTOR",
          minRate: 60000,
          maxRate: 150000,
          suggestedRate: 120000,
          presets: [60000, 90000, 120000, 150000],
          caregiverCount: 3,
          rateBands: [
            { min: 60000, max: 60000 },
            { min: 120000, max: 250000 },
            { min: 250000, max: 260000 },
          ],
        },
        "GET /customer/care-requests/active": () => json(activeReq),
        "POST /customer/care-requests": () => {
          activeReq = {
            id: "req-home-1",
            customerId: "cust-1",
            patientId: patient.id,
            addressId: address.id,
            specialty: "DOCTOR",
            offeredRate: 120000,
            isUrgent: true,
            bookingType: "SINGLE",
            startDate: null,
            endDate: null,
            timeWindowStart: null,
            timeWindowEnd: null,
            recurrenceDays: [],
            visitCount: 1,
            notes: null,
            lat: 31.5204,
            lng: 74.3587,
            city: "Lahore",
            currentRadiusMeters: 5000,
            maxRadiusMeters: 50000,
            status: "OPEN",
            acceptedOfferId: null,
            bookingId: null,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            createdAt: new Date().toISOString(),
            patient: { id: patient.id, name: patient.name },
            address: { id: address.id, label: address.label, addressLine: address.addressLine, city: address.city },
            offers: [
              {
                id: "off-home-1",
                caregiverId: "cg1",
                offeredRate: 150000,
                etaMinutes: 4,
                distanceMeters: 1200,
                note: "On the way",
                status: "PENDING",
                expiresAt: new Date(Date.now() + 90_000).toISOString(),
                createdAt: new Date().toISOString(),
                caregiver: {
                  id: "cg1",
                  fullName: "Dr. Sara",
                  specialty: "DOCTOR",
                  experienceYears: 6,
                  ratingAverage: "4.9",
                  ratingCount: 15,
                  photoUrl: null,
                },
              },
            ],
          };
          return json(activeReq, 201);
        },
        "POST /customer/care-requests/req-home-1/offers/off-home-1/accept": () =>
          json({ requestId: "req-home-1", offerId: "off-home-1", bookingId: "bk-home-1", visitId: "vis-1", agreedRate: 150000 }, 201),
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<CustomerHome />, { storageKey: STORAGE_KEY });

    // Live Radar Map is visible right away even before turning Urgent ON (scheduled / regular mode).
    expect(await screen.findByText(/1 online nearby/i)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: new RegExp(messages.en.customerA.home.regularPlan, "i") })).toBeInTheDocument();

    // Toggle "Need an urgent visit right now?" switch inside the unified Home card.
    const urgentSwitch = await screen.findByRole("switch", {
      name: new RegExp(messages.en.customerA.home.urgentToggleTitle, "i"),
    });
    await user.click(urgentSwitch);

    // Dynamic preset chip from feeGuide (Rs 600, Rs 1,200, Rs 1,500) appears cleanly.
    expect(await screen.findByRole("button", { name: /600/ })).toBeInTheDocument();

    const broadcastBtn = await screen.findByRole("button", { name: new RegExp(t.broadcastBtn, "i") });
    await user.click(broadcastBtn);

    expect(await screen.findByText(/Dr\. Sara/)).toBeInTheDocument();
    const acceptBtn = await screen.findByRole("button", { name: new RegExp(t.acceptOffer, "i") });
    await user.click(acceptBtn);

    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/customer/bookings/bk-home-1"));
    expect(f.calls.some((c) => c.method === "POST" && apiPath(c) === "/customer/care-requests")).toBe(true);
  });

  it("disables booking buttons on a caregiver profile when caregiver is onActiveVisit", async () => {
    const tProfile = messages.en.customerA.profile;
    mockFetch(
      router({
        "GET /caregivers/cg1": { ...caregiver, onActiveVisit: true, availableNow: false, busySlots: [] },
        "GET /customer/bookings": { items: [], total: 0, page: 1, limit: 50 },
      }),
    );

    renderWithProviders(<CaregiverProfilePage />, { storageKey: STORAGE_KEY });

    const disabledBtns = await screen.findAllByRole("button", { name: new RegExp(tProfile.bookDisabledOnVisit, "i") });
    expect(disabledBtns.length).toBeGreaterThanOrEqual(1);
    for (const btn of disabledBtns) {
      expect(btn).toBeDisabled();
    }
  });
});
