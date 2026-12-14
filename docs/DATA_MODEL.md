# OpenDB Data Model Notes

OpenDB component files combine public product specifications with the identifiers BuildCores uses to match the same product across sources. The category schemas in [`/schemas`](../schemas/) are the validation contract for these files.

## Record and product identifiers

`opendb_id` is the stable UUID for an OpenDB record. It must match the component file name without the `.json` extension.

When a component has a canonical identity snapshot, it is stored in the top-level `identifiers` object:

```json
{
  "opendb_id": "123e4567-e89b-42d3-a456-426614174000",
  "identifiers": {
    "revision": "2026-12-07T18:21:31.261Z",
    "identifiers": [
      {
        "type": "mpn",
        "value": "EXAMPLE-MODEL-123",
        "region": "all"
      }
    ],
    "retailer_listings": [
      {
        "source": "example-retailer",
        "channel": "us",
        "source_product_id": "example-listing-123"
      }
    ]
  }
}
```

- `revision` is the timestamp of the latest pricing identity change. Keep the exported value when editing an existing part. Use `null` for a new part.
- `identifiers` is the complete set of canonical product identifiers. Supported `type` values are `upc`, `ean`, `gtin`, and `mpn`. Use `region: "all"` when an identifier is not region-specific.
- `retailer_listings` is the complete set of retailer product mappings. Each entry identifies a source, channel, and source-specific product ID, with one SKU per source and channel.

Older exports with a numeric `version` remain valid. Keep their version and listing fields (`pricing_enabled`, `verified`, and any `excluded_source_offer_ids`) when editing those files.

The two arrays are full snapshots, not partial patches. Preserve existing entries when adding or changing one. For an ordinary specification-only edit, leave the entire `identifiers` object unchanged. Components without a canonical identity snapshot may omit the top-level object.

## The different meanings of `type`

The word `type` appears in several unrelated places:

- In a JSON Schema, `"type"` is a standard keyword describing a value as an object, string, number, array, and so on. It is not a component field.
- In `identifiers.identifiers[]`, `type` classifies an identifier as a UPC, EAN, GTIN, or MPN. This field is required and is not deprecated.
- In a Storage component, the public product field is `storage_type`, with values such as `SSD`, `HDD`, or `SSHD`.

The old top-level Storage product field `type` is deprecated and is no longer emitted by the OpenDB export. Do not add it to new or edited Storage records; use `storage_type` instead. Historical files may temporarily contain the old field until the next catalog data sync removes it.

## Schema maintenance

The repeated identity definition in every category schema comes from the BuildCores data model. When synchronizing new schemas from BuildCoresBase, preserve both accepted identity formats while version-based files remain supported.

The BuildCores exporter also treats each canonical category specification schema as a field allowlist. It recursively copies only declared `v2Fields` properties, including properties inside object arrays, before adding OpenDB-specific fields such as `opendb_id` and `identifiers`. Persisted database-only or removed fields are therefore omitted from the next generated seed without category-specific cleanup rules.
