# VATSIM Coverage Planner

Pick a date and takeoff time (Mountain time), an aircraft and how long you want to be in the air. The planner checks every ATC booking and event on VATSIM worldwide and suggests the routes with the most controller coverage at the departure, along the way, and at the arrival.

Live site: https://bullettacos.github.io/vatsim-coverage/

## How it works
- **Right now** mode reads the live VATSIM controller list (directly, or from the `live` branch that a GitHub Action refreshes every 5 minutes). Each controller's likely sign-off time comes from their controller info ("online until 2300z"), their booking, or how long that same controller's past sessions lasted (tracked by VATSIM ID only, no names), falling back to that position, then that position type network-wide. The Action records every finished session in `stats.json` on the `live` branch, so the estimates improve over time. Sessions worked for an event (an event booking, or an event airport in their airspace) are kept out of everyday habits and weekly patterns, since event sessions run longer; during an event, the controller is expected to stay until it ends.
- `data/bookings.json` and `data/events.json` are refreshed every 30 minutes by a GitHub Action from VATSIM's ATC booking API and events calendar. The page also tries VATSIM directly first.
- `data/ref.json` (airports, Center and Approach airspace) is rebuilt every Monday from the [VAT-Spy Data Project](https://github.com/vatsimnetwork/vatspy-data-project), the [SimAware TRACON Project](https://github.com/vatsimnetwork/simaware-tracon-project) and [OurAirports](https://ourairports.com/).
- Scoring: 30% departure coverage, 30% arrival coverage, 40% of the route under an active Center or Approach. Own Tower/Ground/Clearance (or an event) counts fully at an airport. Approach or Center working top-down counts 85% / 70% at airports that have a real-world tower, and 55% / 45% at non-towered fields (IFR clearance only, self-announce on CTAF). Ties go to routes with more different controllers, then bigger airports. Checkboxes let you count only some controller types (e.g. Center only); scores are then measured against the best those types can give.

- **Usually-on controllers**: the live job also counts, for every hour of the week, how often each position is online. Plan-ahead mode adds controllers who are usually on at that hour but didn't book, weighted by how often they show up. Patterns fade by a quarter every week so recent weeks count most, and positions nobody has used in 6 weeks are dropped.
- **Weather**: current METARs (aviationweather.gov, refreshed every 30 minutes) on every route, with Prefer VFR / IFR practice options.
- **Traffic**: aircraft on the ground and inbound at each airport right now, or how busy it usually is at that hour when planning ahead. Session lengths are stored with average nearby traffic so we can later learn whether busy controllers stay longer.

Booking is optional on VATSIM, so real coverage can be higher than shown. For flight simulation only.
