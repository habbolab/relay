import config from "./relay.json" with { type: "json" };
import { createRelay } from "./handler.js";

export default createRelay(config);
