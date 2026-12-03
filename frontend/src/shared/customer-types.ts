/**
 * Customer-facing API shapes (patients, addresses, public caregivers,
 * bookings, payments), derived from the backend service code.
 * Dates are ISO strings; Decimals are strings; money is integer paisa.
 */
import type { Booking, CaregiverVisitDetail, PaymentMethod, PaymentStatus, PatientRelation, Visit } from "./caregiver-types";
import type { CaregiverBadge, LicenseBody, PayoutStatus, Specialty } from "./types";
import type { BookingType } from "./caregiver-types";

/* ---- Public caregiver directory (GET /caregivers, @Public) -------------- */

/** GET /caregivers?specialty=&city=&page=&limit= item (approved + active only, best rated first). */
export interface CaregiverSearchItem {
  id: string;
  specialty: Specialty;
  ratePerVisit: number;
  minRatePerVisit?: number | null;
  maxRatePerVisit?: number | null;
  experienceYears: number | null;
  bio: string | null;
  ratingAverage: string;
  ratingCount: number;
  serviceArea: { cities: string[] };
  user: { fullName: string };
  /** Viewable profile photo URL (null when none uploaded). */
  photoUrl: string | null;
  /** Ranking tier, computed by the backend on every read. */
  badge?: CaregiverBadge;
  /** True while the caregiver has an active/pending-checkout visit right now. */
  onActiveVisit?: boolean;
}

/** GET /caregivers/:id */
/** A caregiver from the nearby-now (emergency) search: base fields + live distance/ETA. */
export interface NearbyCaregiver extends CaregiverSearchItem {
  /** Great-circle metres from the customer's point. */
  distanceMeters: number;
  /** Rough minutes to reach the customer at an average speed. */
  etaMinutes: number;
  availableNow: boolean;
  lat?: number;
  lng?: number;
}

export interface BusySlot {
  date: string;
  timeWindowStart: string;
  timeWindowEnd: string;
}

export interface PublicCaregiver extends CaregiverSearchItem {
  licenseNumber?: string;
  licenseBody: LicenseBody;
  createdAt: string;
  /** True when the caregiver is opted in for immediate visits with a fresh live fix right now. */
  availableNow?: boolean;
  /** Today/future confirmed or live visit windows for conflict pre-checks on the booking screen. */
  busySlots?: BusySlot[];
}

/* ---- Patients & addresses ------------------------------------------------ */

export interface PatientInput {
  name: string;
  relationship?: PatientRelation;
  /** YYYY-MM-DD */
  dateOfBirth?: string;
  gender?: string;
  medicalContext?: string;
}

export interface AddressInput {
  label?: string;
  addressLine: string;
  city: string;
  /** Decimal strings, up to 8 decimal places. */
  latitude: string;
  longitude: string;
}

/* ---- Bookings ------------------------------------------------------------ */

export interface CreateBookingInput {
  patientId: string;
  caregiverId: string;
  addressId: string;
  type?: "SINGLE" | "RECURRING";
  /** ASAP booking: SINGLE only; the caregiver gets a short response window and must be nearby. */
  isImmediate?: boolean;
  /** YYYY-MM-DD */
  startDate: string;
  endDate: string;
  /** HH:mm */
  timeWindowStart: string;
  timeWindowEnd: string;
  /**
   * Recurring only: 1 = Monday … 7 = Sunday, sent as JSON numbers. The spec
   * says string[], but the DTO validates @IsInt({ each }) @Min(1) @Max(7).
   */
  weekdays?: number[];
  promoCode?: string;
  replaceExistingBookingId?: string;
  /** Customer-offered fee per visit (paisa), constrained by the caregiver bracket. */
  offeredRate?: number;
}

export interface BlockingBookingSummary {
  id: string;
  status: "REQUESTED" | "CONFIRMED";
  type: "SINGLE" | "RECURRING";
  serviceType: Specialty;
  caregiverName: string | null;
  patientName: string;
  startDate: string;
  endDate: string;
  timeWindowStart: string;
  timeWindowEnd: string;
  isImmediate: boolean;
  hasLiveVisit: boolean;
}

export interface CustomerBookingGuard {
  hasUnpaidPayment: boolean;
  unpaidVisitId: string | null;
  blockedByLiveVisit: boolean;
  liveVisitId: string | null;
  liveBookingId: string | null;
  openCareRequest?: { id: string; specialty: Specialty; offeredRate: number; expiresAt: string } | null;
  blockingBooking: BlockingBookingSummary | null;
  regularPlan?: {
    id: string;
    serviceType: Specialty;
    caregiverName: string | null;
    startDate: string;
    endDate: string;
    timeWindowStart: string;
    timeWindowEnd: string;
  } | null;
}

/** GET /customer/bookings item: booking + visits only. */
export interface CustomerBookingListItem extends Booking {
  visits: Visit[];
  /** Completed visits this caregiver already did for this customer's family (excludes this booking). */
  priorVisitsWithCaregiver?: number;
}

export interface RescheduleInput {
  visitId: string;
  newDate: string;
  timeWindowStart: string;
  timeWindowEnd: string;
}

/** GET /customer/visits/:id/location + realtime `visit.location` — the caregiver's live position while EN_ROUTE. */
export interface VisitLocation {
  visitId: string;
  lat: number;
  lng: number;
  /** ISO timestamp of the fix. */
  at: string;
  /** Rough minutes to the visit address at an average speed. */
  etaMinutes: number;
  /** True when this is a pre-stream fallback ETA (caregiver's last ambient fix), not a live per-visit fix. */
  estimate?: boolean;
}

/**
 * GET /customer/visits/:id — same include as the caregiver visit detail (no caregiver identity),
 * but the customer sees their OWN phone (used for the check-in code), which caregiver responses omit.
 */
export type CustomerVisitDetail = Omit<CaregiverVisitDetail, "booking"> & {
  booking: CaregiverVisitDetail["booking"] & { customer: { id: string; phone: string; fullName: string } };
};

/* ---- Payments ------------------------------------------------------------ */

export interface CustomerPayment {
  id: string;
  visitId: string;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  commissionAmount: number;
  caregiverAmount: number;
  gatewayRef: string | null;
  paidAt: string | null;
  payoutRequestId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Phase 15: two-sided cash — PAID only once both are set. */
  customerConfirmedAt?: string | null;
  caregiverConfirmedAt?: string | null;
  confirmationNote?: string | null;
}

/** GET /customer/payments item and GET /customer/payments/:id */
export interface CustomerPaymentWithVisit extends CustomerPayment {
  /** Set once the caregiver's share is part of a payout request. */
  payoutRequest: { id: string; status: PayoutStatus } | null;
  visit: Visit & {
    booking: Booking & {
      patient: { id: string; name: string };
      customer: { id: string; phone: string; fullName: string };
    };
  };
}

/**
 * POST /customer/payments response. Cash returns the bare payment row; a
 * gateway method (CARD via Stripe, or JazzCash/Easypaisa) returns the payment
 * plus a hosted-checkout URL the customer is redirected to.
 */
export type InitiatePaymentResult = CustomerPayment | { payment: CustomerPayment; checkoutUrl: string };

/** GET /promos/quote — a per-visit discount preview for the review step. */
export interface PromoQuote {
  code: string;
  discountAmount: number;
  perVisitAfterDiscount: number;
}

export interface ReviewInput {
  /** 1–5 */
  rating: number;
  comment?: string;
}

/* ---- Live Urgent Care Requests & Offer Bidding ------------------------- */

export interface CreateCareRequestInput {
  patientId: string;
  addressId: string;
  specialty: Specialty;
  offeredRate: number;
  isUrgent?: boolean;
  bookingType?: BookingType;
  startDate?: string;
  endDate?: string;
  timeWindowStart?: string;
  timeWindowEnd?: string;
  recurrenceDays?: number[];
  notes?: string;
}

export interface CareOfferItem {
  id: string;
  caregiverId: string;
  offeredRate: number;
  etaMinutes: number;
  distanceMeters: number;
  note: string | null;
  status: "PENDING" | "ACCEPTED" | "REJECTED" | "EXPIRED" | "WITHDRAWN";
  expiresAt: string;
  createdAt: string;
  caregiver: {
    id: string;
    fullName: string;
    specialty: Specialty;
    experienceYears: number | null;
    ratingAverage: string;
    ratingCount: number;
    photoUrl: string | null;
    badge?: CaregiverBadge;
  };
}

export interface CareRequestDetail {
  id: string;
  customerId: string;
  patientId: string;
  addressId: string;
  specialty: Specialty;
  offeredRate: number;
  isUrgent: boolean;
  bookingType: BookingType;
  startDate: string | null;
  endDate: string | null;
  timeWindowStart: string | null;
  timeWindowEnd: string | null;
  recurrenceDays: number[];
  visitCount: number;
  notes: string | null;
  lat: number;
  lng: number;
  city: string;
  currentRadiusMeters: number;
  maxRadiusMeters: number;
  status: "OPEN" | "ACCEPTED" | "CANCELLED" | "EXPIRED";
  acceptedOfferId: string | null;
  bookingId: string | null;
  expiresAt: string;
  createdAt: string;
  patient: { id: string; name: string } | null;
  address: { id: string; label: string | null; addressLine: string; city: string } | null;
  offers: CareOfferItem[];
  onlineNotifiedCount?: number;
}

export interface AcceptCareOfferResult {
  requestId: string;
  offerId: string;
  bookingId: string;
  visitId: string;
  agreedRate: number;
}

export interface CareFeeGuide {
  specialty: Specialty;
  minRate: number;
  maxRate: number;
  suggestedRate: number;
  presets: number[];
  caregiverCount: number;
  rateBands?: Array<{ min: number; max: number }>;
}
