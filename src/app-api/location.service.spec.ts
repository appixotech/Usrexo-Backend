import { haversineKm, parseGoogleAddressComponents, sanitizeSessionToken } from './location.service';

describe('location helpers', () => {
  it('computes accurate rounded haversine distance in km', () => {
    // Noida Sector 62 to Noida Sector 18 (~6.5 - 7 km)
    const km = haversineKm(28.6279, 77.3649, 28.5708, 77.3261);
    expect(km).toBeGreaterThan(6);
    expect(km).toBeLessThan(8.5);

    // Identical coordinates = 0
    expect(haversineKm(28.6279, 77.3649, 28.6279, 77.3649)).toBe(0);
  });

  it('parses classic Google address_components cleanly', () => {
    const parsed = parseGoogleAddressComponents(
      [
        { long_name: 'Sector 62', types: ['sublocality_level_1', 'sublocality'] },
        { long_name: 'Noida', types: ['locality'] },
        { long_name: 'Uttar Pradesh', types: ['administrative_area_level_1'] },
        { long_name: '201309', types: ['postal_code'] },
      ],
      'Sector 62, Noida, Uttar Pradesh 201309, India',
    );

    expect(parsed).toEqual({
      area: 'Sector 62',
      city: 'Noida',
      state: 'Uttar Pradesh',
      pincode: '201309',
    });
  });

  it('parses Places API (New) addressComponents format cleanly', () => {
    const parsed = parseGoogleAddressComponents(
      [
        { longText: 'Indiranagar', types: ['sublocality_level_1'] },
        { longText: 'Bengaluru', types: ['locality'] },
        { longText: 'Karnataka', types: ['administrative_area_level_1'] },
        { longText: '560038', types: ['postal_code'] },
      ],
      'Indiranagar, Bengaluru, Karnataka 560038, India',
    );

    expect(parsed).toEqual({
      area: 'Indiranagar',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560038',
    });
  });

  it('validates Google Places sessionToken format cleanly', () => {
    expect(sanitizeSessionToken('  abc12345-def6-7890  ')).toBe('abc12345-def6-7890');
    expect(sanitizeSessionToken('short')).toBeUndefined();
    expect(sanitizeSessionToken('bad token with spaces!')).toBeUndefined();
    expect(sanitizeSessionToken(undefined)).toBeUndefined();
  });
});
