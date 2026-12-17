# Try a House – HubSpot app

The HubSpot OAuth app that lets a maker send Try a House inquiries to their own HubSpot (src/tahlink.js).
HubSpot builds apps only from projects, so this folder is that project. GitHub Actions uploads it
(.github/workflows/hubspot.yml) with the repo secret HUBSPOT_PERSONAL_ACCESS_KEY (Eva sets it; account 150016090 is in the workflow).
After the first upload: HubSpot → Development → Projects → try-a-house → Try a House → Auth: client id goes to
wrangler.jsonc (HUBSPOT_CLIENT_ID), the client secret to the worker secret HUBSPOT_CLIENT_SECRET.
