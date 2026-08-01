import type { PrintifyEvent } from "../../src/webhook/handler.js";

/**
 * Shapes taken verbatim from the Printify API reference "Payload examples",
 * then retargeted onto the reference incident: TBA333038653351, Amazon
 * Shipping, Hebron KY -> Dallas TX. §1, §11
 */
export const shipmentCreated: PrintifyEvent = {
  id: "653b6be8-2ff7-4ab5-a7a6-6889a8b3bbf5",
  type: "order:shipment:created",
  created_at: "2026-07-23 04:16:00+00:00",
  resource: {
    id: "5a96f649b2439217d070f507",
    type: "order",
    data: {
      shop_id: 815256,
      shipped_at: "2026-07-23 04:16:00+00:00",
      carrier: {
        code: "AMAZON",
        tracking_number: "TBA333038653351",
        tracking_url: "https://track.amazon.com/tracking/TBA333038653351",
      },
      skus: ["6220"],
    },
  },
};

export const shipmentDelivered: PrintifyEvent = {
  id: "753b6be8-2ff7-4ab5-a7a6-6889a8b3bbf5",
  type: "order:shipment:delivered",
  created_at: "2026-07-28 18:02:00+00:00",
  resource: {
    id: "5a96f649b2439217d070f507",
    type: "order",
    data: {
      shop_id: 815256,
      delivered_at: "2026-07-28 18:02:00+00:00",
      carrier: {
        code: "AMAZON",
        tracking_number: "TBA333038653351",
        tracking_url: "https://track.amazon.com/tracking/TBA333038653351",
      },
      skus: ["6220"],
    },
  },
};

/** A second parcel on the same Printify order. §4 */
export const secondParcelCreated: PrintifyEvent = {
  ...shipmentCreated,
  id: "853b6be8-2ff7-4ab5-a7a6-6889a8b3bbf5",
  resource: {
    ...shipmentCreated.resource,
    data: {
      ...shipmentCreated.resource!.data!,
      carrier: {
        code: "USPS",
        tracking_number: "9400110200828911663274",
        tracking_url: "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400110200828911663274",
      },
    },
  },
};

/** GET /v1/shops/{shop_id}/orders/{order_id}.json */
export const printifyOrder = {
  id: "5a96f649b2439217d070f507",
  address_to: { first_name: "Dana", last_name: "Whitfield" },
  line_items: [
    { metadata: { sku: "6220", title: "Heavyweight Tee" }, fulfilled_at: "2026-07-23 04:16:00+00:00" },
  ],
  metadata: {
    order_type: "external",
    shop_order_id: 3891746205,
    shop_order_label: "3891746205",
    shop_fulfilled_at: "2026-07-23 04:16:00+00:00",
  },
};
