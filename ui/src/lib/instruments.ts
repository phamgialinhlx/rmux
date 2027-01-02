/** The instruments in the right sidebar, in their starting order. See `WidgetRail`. */
export const INSTRUMENTS = ["clock", "goals", "host", "processes", "uplink", "usage", "sent", "note", "session"] as const;
export type InstrumentId = (typeof INSTRUMENTS)[number];

export const INSTRUMENT_NAMES: Record<InstrumentId, string> = {
  clock: "Clock",
  goals: "Today · goals",
  host: "Host",
  processes: "Top processes",
  uplink: "Uplink",
  usage: "Token spend",
  sent: "Sent",
  note: "Note",
  session: "Session",
};

export const INSTRUMENTS_ORDER_KEY = "rmux.widgetRail.order";
export const INSTRUMENTS_ENABLED_KEY = "rmux.widgetRail.enabled";
/** Which instruments existed when the enabled list was written; see `readEnabled`. */
export const INSTRUMENTS_KNOWN_KEY = "rmux.widgetRail.known";
