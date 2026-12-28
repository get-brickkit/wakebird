/**
 * Since when somebody could reach us. While the server or its database was away, a location that called and a job that
 * pushed were not heard, so their silence before that says nothing.
 */
let locationsFrom = Date.now();
let pushesFrom = 0;

/** The database is back. */
export const hearAgain = (now = Date.now()) => {
    locationsFrom = now;
    pushesFrom = now;
};

/** The server is back after a while. A quick restart does not count: a job that runs once a day would get another day. */
export const hearPushesAgain = (now = Date.now()) => {
    pushesFrom = now;
};

// A start or a return by a clock that was ahead is no later than now.
export const hearsLocationsFrom = () => (locationsFrom = Math.min(locationsFrom, Date.now()));
export const hearsPushesFrom = () => (pushesFrom = Math.min(pushesFrom, Date.now()));
