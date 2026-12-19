// Operator capsules subscribed to a board: the kinds they can ask for, how a
// board event becomes a delivery, the pass that queues deliveries after every
// tick, the deliverer that sends them off the tick path, and the three
// commands. The registry itself is lease-file state, in
// src/transit/board/subscriptionStore.ts.

export {
  SUBSCRIPTION_EVENT_KINDS,
  DEFAULT_SUBSCRIPTION_KINDS,
  type SubscriptionEventKind,
  type SubscriptionCard,
  type SubscriptionEvent,
  type Subscriber,
  type SubscriberState,
} from "./types.js";
export { SUBSCRIBER_NAME_PATTERN, parseSubscriberName, parseSubscriberDoor, parseSubscriptionKinds } from "./validate.js";
export { subscriptionEventsOf, eventForSubscriber, type ClassifyContext } from "./classify.js";
export { formatDeliveryTask, deliveryHeadline, REDELIVERY_NOTE } from "./message.js";
export { standingCapacityHold, CAPACITY_HELD_EVENT } from "./capacityHold.js";
export { createSubscriptionFeed, type SubscriptionFeed, type SubscriptionFeedOptions } from "./feed.js";
export {
  createDeliverer,
  deliveryBackoffMs,
  a2aDeliverySend,
  NEVER_TAKEN_ERROR,
  recordDoorTokenFor,
  DELIVERY_SEND_TIMEOUT_MS,
  DELIVERY_STOP_GRACE_MS,
  DELIVERY_BACKOFF_BASE_MS,
  DELIVERY_BACKOFF_MAX_MS,
  DOOR_TOKEN_CACHE_MS,
  type Deliverer,
  type DelivererOptions,
  type DeliveryResult,
  type DeliverySend,
} from "./deliverer.js";
