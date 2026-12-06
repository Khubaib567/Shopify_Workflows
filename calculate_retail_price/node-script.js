import express from 'express';
import crypto from 'crypto';
import 'dotenv/config';

const app = express();

// LOADED THE SECURE ENV. VARIABLES
const SHOP_DOMAIN = process.env.SHOP_DOMAIN;
const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const WEBHOOK_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || CLIENT_SECRET;
const PORT = process.env.PORT || 3000;

const API_URL = `https://${SHOP_DOMAIN}/admin/api/2026-10/graphql.json`;

// IN-MEMORY CACHE FOR THE 24-HOUR SHOPIFY ACCESS TOKEN
let cachedToken = null;
let tokenExpiresAt = 0;

/**
 * EXCHANGES CLIENT ID & CLIENT SECRET FOR A FRESH 24-HOUR ADMIN API ACCESS TOKEN
 */
async function getAccessToken() {
  // REUSE TOKEN IF IT IS STILL VALID (WITH A 5-MINUTE SAFETY BUFFER)
  if (cachedToken && Date.now() < tokenExpiresAt - 5 * 60 * 1000) {
    return cachedToken;
  }

  // OTHERWISE FETCH THE NEW ACCESS TOKEN WITHIN 5 MINUTES SAFETY INTERVAL.
  const response = await fetch(`https://${SHOP_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: 'client_credentials',
    }),
  });

  // IF REQEUST HAS FAILED DUE TO NETWORK ON TUNNEL ISSUE
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to fetch Shopify token (${response.status}): ${errorText}`);
  }

  // GET THE ACCESS TOKEN DATA
  const data = await response.json();
  cachedToken = data.access_token;
  // SET THE EXPIRES_IN IS TYPICALLY 86399 SECONDS (24 HOURS)
  tokenExpiresAt = Date.now() + (data.expires_in || 86399) * 1000;

  console.log('Fetched new 24-hour Shopify Admin access token');
  return cachedToken;
}

/**
 * HELPER TO RUN GRAPHQL QUERIES/MUTATIONS AGAINST SHOPIFY ADMIN API
 */
async function shopifyGraphQL(query, variables = {}) {
  const token = await getAccessToken();
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': token,
    },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

/**
 * WEBHOOK LISTENER FOR INVENTORY_ITEMS/UPDATE
 */
app.post('/webhooks/inventory-cost', express.raw({ type: 'application/json' }), async (req, res) => {
  // 1. VERIFY SHOPIFY HMAC SIGNATURE TO UPDATE THE SHOPIFY PRODUCT DATA
  const hmac = req.get('X-Shopify-Hmac-Sha256');
  const hash = crypto.createHmac('sha256', WEBHOOK_SECRET).update(req.body).digest('base64');

  // IF THE SETTLE WEBHOOK SECRET HAS FAILED TO VERIFY
  if (hmac !== hash) {
    console.warn('Rejected webhook with invalid HMAC signature');
    return res.status(401).send('Invalid signature');
  }

  // ACKNOWLEDGE IMMEDIATELY SO SHOPIFY DOES NOT TIME OUT
  res.status(200).send('OK');

  // GET THE PRODUCT PAYLOAD
  const payload = JSON.parse(req.body.toString());
  // GET THE COST PER ITEM VALUE
  const newCost = parseFloat(payload.cost);
  // GET THE INVENTORY GID OBJECT ID
  const inventoryItemGid = payload.admin_graphql_api_id;

  // IF COST PER ITEM IS NULL OR LESS THAN ZERO
  if (!newCost || newCost <= 0) return;

  try {
    // 2. THEN CREATE A LOOKUP QUERY TO UPDATE THE VARIANT FINAL PRICE IN FOLLOWING HIERARCHY :
    // INVENTORY ---- > VARIANT ------> PRODUCT
    const lookupQuery = `
      query getVariant($id: ID!) {
        inventoryItem(id: $id) {
          variant {
            id
            price
            product { id title }
          }
        }
      }
    `;
    // PASS THE INVENTORY OBJECT ID AS QUERY PARAMETER
    const lookupData = await shopifyGraphQL(lookupQuery, { id: inventoryItemGid });
    // GET THE VARIANT OBJECT FTER QUERY THE DATA
    const variant = lookupData?.data?.inventoryItem?.variant;
    // IF THE VARIANT OBJECT HAS NULL
    if (!variant) return;

    // 3. CALCULATE NEW RETAIL PRICE (EXAMPLE: 45% MARKUP OVER LANDED COST)
    const targetPrice = (newCost * 1.45).toFixed(2);

    // PREVENT UNNECESSARY API WRITES IF PRICE ALREADY MATCHES
    if (parseFloat(variant.price) === parseFloat(targetPrice)) return;

    // 4. UPDATE THE VARIANT RETAIL PRICE
    const updateMutation = `
      mutation updatePrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          userErrors { field message }
        }
      }
    `;

    // UPDATE THE VARIANT RETAIL PRICE BASED ON VARIANT'S PRODUCT ID
    const updateRes = await shopifyGraphQL(updateMutation, {
      productId: variant.product.id,
      variants: [{ id: variant.id, price: targetPrice }],
    });

    // IF RETURN ANY USER CONSOLE ERROR
    const errors = updateRes?.data?.productVariantsBulkUpdate?.userErrors;
    if (errors?.length) {
      console.error('Shopify userErrors:', errors);
    } else {
      console.log(`Updated "${variant.product.title}" to $${targetPrice} (New Cost: $${newCost})`);
    }
  } catch (err) {
    console.error('Error processing cost update:', err);
  }
});

app.listen(PORT, () => console.log(`Cost-to-Price Sync listening on port ${PORT}`));
