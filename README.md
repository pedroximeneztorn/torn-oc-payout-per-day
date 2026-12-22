# Torn OC 2.0 Daily Payout

A userscript that adds a payout line to every Organized Crime 2.0 card on your faction's crimes page: your expected cut per slot, and what that works out to **per day** of planning, so you can tell which open slot is actually worth joining.

![Daily payout line and role weights on an OC card](https://raw.githubusercontent.com/pedroximeneztorn/torn-oc-payout-per-day/main/docs/screenshots/crime-cards.png)

Click the `?` on the line to see the full working: raw payout, faction cut, success chance, chain pool and per-slot share.

![Expanded calculation breakdown](https://raw.githubusercontent.com/pedroximeneztorn/torn-oc-payout-per-day/main/docs/screenshots/breakdown.png)

## How it calculates

- **Cash crimes** use the observed range of successful payouts and the average weighted by how often each outcome happens (not just the midpoint).
- **Item crimes** (Stage Fright, Best of the Lot, Crane Reaction, …) value the drops at live item-market prices from the API, cached for 24 hours. Vendor-only items fall back to their sell price.
- **Chain crimes** (No Reserve → Bidding War, Stacking the Deck → Ace in the Hole, Manifest Cruelty → Gone Fission → Crane Reaction, Lock Stock → Hostile Takeover) share the final payout across every slot in the chain. Each earlier step also has to succeed and spawn the next.
- **Success** is weighted by role (on by default): filled roles use the member's success chance, open roles the *Assume joiners at* %. If weights are unavailable it falls back to the flat baseline, and the `?` breakdown says why. Later chain steps use the baseline.
- **Daily** divides by the time left in the queue if you can still join the crime, and by the scenario's nominal length otherwise.

## Settings

The settings panel sits under the OC tabs. The same options are in the Tampermonkey menu:

![Settings panel](https://raw.githubusercontent.com/pedroximeneztorn/torn-oc-payout-per-day/main/docs/screenshots/settings.png)

- **Faction payout %**: the share your faction pays out to participants (default 90%).
- **Success baseline %**: the assumed chance of a single crime succeeding (default 80%), used when weighted success is off or unavailable, and for later chain steps.
- **Weighted success** (switch, on by default): weight success by who's in the crime, or use the flat baseline.
- **Assume joiners at %**: the success chance assumed for whoever fills an open role (default 70%).
- **Show role weights** (switch, off by default): show each role's weight (as a %) under it, with ▲ / ▼ on the highest and lowest. Roles other members hold, and open ones where your chance is under your joiner %, are greyed; your own role is compared with the open ones, so ▲ shows if a better one was available. If you also run [Torn OC Weights Under Roles](https://greasyfork.org/en/scripts/547973-torn-oc-weights-under-roles), its box wins and this one stays hidden.

Below the settings, a status block shows the API key in use (a public-access key is enough; it's only used to fetch item prices) and when item prices and role weights were last fetched. Prices are cached for 24 hours and role weights for a week; **Force market sync** and **Force weights sync** refresh them now.

## Credits

rem4rk helped with the first version of this: see his [forum post](https://www.torn.com/forums.php#/p=threads&f=67&t=16559708&b=0&a=0&start=0&to=28102147) and his original [OC Efficiency script on Greasy Fork](https://greasyfork.org/en/scripts/575734-oc-efficiency-calculate-expected-value-daily-payouts-stop-guessing-start-optimizing). As he's been Fedded, I guess I Am The Captain Now.

Cash payout figures come from the crowdsourced outcome data in [Torn OC Scenario Tracker](https://www.torn.com/forums.php#/p=threads&f=67&t=16458267&b=0&a=0) by Allenone [2033011]. Role weights come from the same project's public API, an idea taken from JohnNash's [Torn OC Weights Under Roles](https://greasyfork.org/en/scripts/547973-torn-oc-weights-under-roles). Scenario lengths, slots and item drops come from the Torn wiki's Organized Crime 2.0 page.

## License

MIT
