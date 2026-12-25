import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface PlaceSuggestion {
  placeId: string;
  primaryText: string;
  secondaryText: string;
  description: string;
}

export interface ResolvedLocation {
  placeId?: string;
  formattedAddress: string;
  area: string;
  city: string;
  state: string;
  pincode: string;
  lat: number;
  lng: number;
}

interface AddressComponentLike {
  long_name?: string;
  longText?: string;
  types?: string[];
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const km = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(km * 10) / 10;
}

export function parseGoogleAddressComponents(
  components: AddressComponentLike[] = [],
  formattedAddress = '',
): { area: string; city: string; state: string; pincode: string } {
  const find = (types: string[]) => {
    for (const t of types) {
      const match = components.find((c) => c.types?.includes(t));
      const val = (match?.long_name ?? match?.longText ?? '').trim();
      if (val) return val;
    }
    return '';
  };

  const area = find(['sublocality_level_1', 'sublocality', 'neighborhood', 'locality', 'administrative_area_level_2']);
  const city = find(['locality', 'administrative_area_level_2', 'administrative_area_level_3']) || area;
  const state = find(['administrative_area_level_1']);
  const pincode = find(['postal_code']);

  return {
    area: area || city || formattedAddress.split(',')[0]?.trim() || '',
    city: city || formattedAddress.split(',')[0]?.trim() || '',
    state,
    pincode,
  };
}

export function sanitizeSessionToken(raw?: string): string | undefined {
  const token = (raw ?? '').trim();
  if (!token) return undefined;
  return /^[a-zA-Z0-9_-]{8,128}$/.test(token) ? token : undefined;
}

@Injectable()
export class LocationService {
  private readonly placeCache = new Map<string, { data: ResolvedLocation; expiresAt: number }>();
  private readonly reverseCache = new Map<string, { data: ResolvedLocation; expiresAt: number }>();
  private readonly cacheTtlMs = 5 * 60 * 1000;

  constructor(private readonly config: ConfigService) {}

  private getApiKey(): string {
    const key =
      this.config.get<string>('GOOGLE_MAPS_API_KEY')?.trim() ||
      process.env.GOOGLE_MAPS_API_KEY?.trim() ||
      '';
    if (!key) {
      throw new ServiceUnavailableException(
        'Google Maps is not configured yet on the server. Add GOOGLE_MAPS_API_KEY in backend environment.',
      );
    }
    return key;
  }

  async autocomplete(rawQuery: string, rawSessionToken?: string): Promise<PlaceSuggestion[]> {
    const q = rawQuery.trim();
    if (q.length < 2) return [];
    const sessionToken = sanitizeSessionToken(rawSessionToken);
    const apiKey = this.getApiKey();

    // 1. Try classic Places Autocomplete API first
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/place/autocomplete/json');
      url.searchParams.set('input', q);
      url.searchParams.set('components', 'country:in');
      if (sessionToken) url.searchParams.set('sessiontoken', sessionToken);
      url.searchParams.set('key', apiKey);
      const res = await fetch(url.toString());
      const json: any = await res.json();

      if (json.status === 'OK' && Array.isArray(json.predictions)) {
        return json.predictions.slice(0, 6).map((p: any) => ({
          placeId: String(p.place_id),
          primaryText: String(p.structured_formatting?.main_text || p.description || ''),
          secondaryText: String(p.structured_formatting?.secondary_text || ''),
          description: String(p.description || ''),
        }));
      }
      if (json.status === 'ZERO_RESULTS') return [];
      if (json.status !== 'REQUEST_DENIED') {
        throw new BadRequestException(json.error_message || `Places lookup failed (${json.status})`);
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
    }

    // 2. Fallback to Places API (New) if classic API is not activated on the key
    const resNew = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
      },
      body: JSON.stringify({
        input: q,
        includedRegionCodes: ['in'],
        ...(sessionToken ? { sessionToken } : {}),
      }),
    });
    const jsonNew: any = await resNew.json();
    if (!resNew.ok) {
      throw new BadRequestException(
        jsonNew?.error?.message || 'Google Places API denied the request. Enable Places API on your key.',
      );
    }
    const suggestions = Array.isArray(jsonNew?.suggestions) ? jsonNew.suggestions : [];
    return suggestions
      .map((s: any) => s.placePrediction)
      .filter(Boolean)
      .slice(0, 6)
      .map((p: any) => ({
        placeId: String(p.placeId || ''),
        primaryText: String(p.structuredFormat?.mainText?.text || p.text?.text || ''),
        secondaryText: String(p.structuredFormat?.secondaryText?.text || ''),
        description: String(p.text?.text || ''),
      }))
      .filter((s: PlaceSuggestion) => s.placeId.length > 0);
  }

  async placeDetails(placeIdRaw: string, rawSessionToken?: string): Promise<ResolvedLocation> {
    const placeId = placeIdRaw.trim();
    if (!placeId) throw new BadRequestException('placeId is required');

    const cached = this.placeCache.get(placeId);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const sessionToken = sanitizeSessionToken(rawSessionToken);
    const apiKey = this.getApiKey();
    let resolved: ResolvedLocation | null = null;

    // 1. Classic Place Details API
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/place/details/json');
      url.searchParams.set('place_id', placeId);
      url.searchParams.set('fields', 'formatted_address,address_components,geometry');
      if (sessionToken) url.searchParams.set('sessiontoken', sessionToken);
      url.searchParams.set('key', apiKey);
      const res = await fetch(url.toString());
      const json: any = await res.json();

      if (json.status === 'OK' && json.result?.geometry?.location) {
        const formatted = String(json.result.formatted_address || '');
        const parsed = parseGoogleAddressComponents(json.result.address_components, formatted);
        resolved = {
          placeId,
          formattedAddress: formatted,
          ...parsed,
          lat: Number(json.result.geometry.location.lat),
          lng: Number(json.result.geometry.location.lng),
        };
      } else if (json.status !== 'REQUEST_DENIED') {
        throw new BadRequestException(json.error_message || `Place details failed (${json.status})`);
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
    }

    // 2. Fallback to Places API (New)
    if (!resolved) {
      const placeUrl = new URL(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`);
      if (sessionToken) placeUrl.searchParams.set('sessionToken', sessionToken);
      const resNew = await fetch(placeUrl.toString(), {
        headers: {
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'id,formattedAddress,addressComponents,location',
        },
      });
      const jsonNew: any = await resNew.json();
      if (!resNew.ok || !jsonNew?.location) {
        throw new BadRequestException(
          jsonNew?.error?.message || 'Could not resolve selected location from Google Places.',
        );
      }
      const formatted = String(jsonNew.formattedAddress || '');
      const parsed = parseGoogleAddressComponents(jsonNew.addressComponents, formatted);
      resolved = {
        placeId,
        formattedAddress: formatted,
        ...parsed,
        lat: Number(jsonNew.location.latitude),
        lng: Number(jsonNew.location.longitude),
      };
    }

    this.placeCache.set(placeId, { data: resolved, expiresAt: Date.now() + this.cacheTtlMs });
    return resolved;
  }

  async reverseGeocode(lat: number, lng: number): Promise<ResolvedLocation> {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new BadRequestException('Valid latitude and longitude are required');
    }

    const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    const cached = this.reverseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const apiKey = this.getApiKey();
    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('latlng', `${lat},${lng}`);
    url.searchParams.set('key', apiKey);
    const res = await fetch(url.toString());
    const json: any = await res.json();

    if (json.status !== 'OK' || !Array.isArray(json.results) || json.results.length === 0) {
      throw new BadRequestException(
        json.error_message || `Could not determine address for coordinates (${json.status}).`,
      );
    }

    const top = json.results[0];
    const formatted = String(top.formatted_address || '');
    const parsed = parseGoogleAddressComponents(top.address_components, formatted);
    const resolved: ResolvedLocation = {
      placeId: top.place_id ? String(top.place_id) : undefined,
      formattedAddress: formatted,
      ...parsed,
      lat,
      lng,
    };

    this.reverseCache.set(cacheKey, { data: resolved, expiresAt: Date.now() + this.cacheTtlMs });
    return resolved;
  }
}
