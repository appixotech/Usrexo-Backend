import {
  PrismaClient,
  UserRole,
  KycStatus,
  ListingStatus,
  ProductCondition,
  PickupMethod,
  BannerPlacement,
} from '@prisma/client';
import * as bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

async function main() {
  console.log('Seeding Usrexo database...');

  // Platform Settings (singleton id=1)
  await prisma.platformSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
  });

  // Admin accounts (separate email + password auth)
  const adminPasswordHash = await bcrypt.hash('UsrexoAdmin@2026', 10);
  await prisma.user.upsert({
    where: { email: 'raghaw@usrexo.in' },
    update: {},
    create: {
      name: 'Raghaw (Super Admin)',
      email: 'raghaw@usrexo.in',
      phone: '+91 90000 00001',
      passwordHash: adminPasswordHash,
      role: UserRole.SUPER_ADMIN,
      isOwnerEnabled: false,
      verifiedMobile: true,
      basicVerified: true,
      kycStatus: KycStatus.VERIFIED,
      location: 'Usrexo HQ, Noida',
      adminPermissions: [
        'dashboard', 'users', 'products', 'categories', 'bookings',
        'payments', 'payouts', 'reports', 'reviews', 'banners', 'settings', 'admins',
      ],
    },
  });

  await prisma.user.upsert({
    where: { email: 'meera.ops@usrexo.in' },
    update: {},
    create: {
      name: 'Meera Joshi (Ops Admin)',
      email: 'meera.ops@usrexo.in',
      phone: '+91 90000 00002',
      passwordHash: adminPasswordHash,
      role: UserRole.ADMIN,
      isOwnerEnabled: false,
      verifiedMobile: true,
      basicVerified: true,
      kycStatus: KycStatus.VERIFIED,
      location: 'Usrexo HQ, Noida',
      adminPermissions: ['dashboard', 'products', 'bookings', 'reports', 'reviews'],
    },
  });

  // Demo App Users (Renter + Owner unified accounts)
  const aarav = await prisma.user.upsert({
    where: { phone: '+91 98765 43210' },
    update: {},
    create: {
      name: 'Aarav Sharma',
      phone: '+91 98765 43210',
      email: 'aarav.sharma@example.in',
      location: 'Noida Sector 62',
      verifiedMobile: true,
      basicVerified: true,
      kycStatus: KycStatus.VERIFIED,
      isOwnerEnabled: true,
      totalEarnings: 14850,
    },
  });

  const priya = await prisma.user.upsert({
    where: { phone: '+91 98112 34098' },
    update: {},
    create: {
      name: 'Priya Nair',
      phone: '+91 98112 34098',
      email: 'priya.nair@example.in',
      location: 'Indiranagar, Bengaluru',
      verifiedMobile: true,
      basicVerified: true,
      kycStatus: KycStatus.VERIFIED,
      isOwnerEnabled: true,
      totalEarnings: 28400,
    },
  });

  // Dynamic Categories
  const catData = [
    { slug: 'cameras', name: 'Cameras & Photography', description: 'DSLR, mirrorless, lenses, tripods, lights', icon: 'Camera', active: true, featured: true, launchNote: 'Priority Launch Category' },
    { slug: 'electronics', name: 'Electronics', description: 'Laptops, tablets, monitors, creator hardware', icon: 'Laptop', active: true, featured: true, launchNote: 'Priority Launch Category' },
    { slug: 'tools', name: 'Tools & Equipment', description: 'Cordless drills, washers, DIY kits', icon: 'Wrench', active: true, featured: true, launchNote: 'Priority Launch Category' },
    { slug: 'outdoor', name: 'Travel & Outdoor', description: 'Camping tents, backpacks, trek gear', icon: 'Tent', active: true, featured: true },
    { slug: 'home', name: 'Home & Furniture', description: 'Appliances, furniture, decor', icon: 'Armchair', active: true, featured: true },
    { slug: 'bikes', name: 'Bikes & Scooters', description: 'Motorcycles, scooters, bicycles', icon: 'Bike', active: false, featured: false, requiresVerification: true, launchNote: 'Gated pending DL, RC, insurance & legal verification' },
  ];

  for (const c of catData) {
    await prisma.category.upsert({ where: { slug: c.slug }, update: {}, create: c });
  }

  const cameras = await prisma.category.findUniqueOrThrow({ where: { slug: 'cameras' } });
  const tools = await prisma.category.findUniqueOrThrow({ where: { slug: 'tools' } });

  // Sample Products
  const existingCount = await prisma.product.count();
  if (existingCount === 0) {
    await prisma.product.create({
      data: {
        ownerId: priya.id,
        categoryId: cameras.id,
        name: 'Canon EOS R50 Mirrorless Camera',
        description: '24.2MP mirrorless camera with RF-S 18-45mm kit lens, extra battery, and 64GB SD card.',
        hourlyPrice: 180,
        dailyPrice: 800,
        weeklyPrice: 4800,
        securityDeposit: 3000,
        location: 'Noida Sector 62',
        city: 'Noida',
        pickupMethod: PickupMethod.BOTH_OPTIONS,
        condition: ProductCondition.LIKE_NEW,
        instructions: 'Keep lens cap on during transit. Charge battery before return.',
        availabilityStart: new Date('2026-12-20'),
        availabilityEnd: new Date('2027-06-30'),
        status: ListingStatus.APPROVED,
        featured: true,
        popular: true,
        images: { create: [{ url: '/images/camera-canon-r50.jpg', sortOrder: 0 }] },
      },
    });

    await prisma.product.create({
      data: {
        ownerId: aarav.id,
        categoryId: tools.id,
        name: '20V Cordless Power Drill & Bit Kit',
        description: 'Heavy-duty drill driver with 2 batteries, fast charger, and 42-piece bit case.',
        hourlyPrice: 90,
        dailyPrice: 350,
        weeklyPrice: 1900,
        securityDeposit: 1200,
        location: 'Noida Sector 62',
        city: 'Noida',
        pickupMethod: PickupMethod.OWNER_PICKUP,
        condition: ProductCondition.GOOD,
        instructions: 'Count all bits before return.',
        availabilityStart: new Date('2026-12-20'),
        availabilityEnd: new Date('2027-06-30'),
        status: ListingStatus.APPROVED,
        featured: true,
        images: { create: [{ url: '/images/tools-drill.jpg', sortOrder: 0 }] },
      },
    });
  }

  // Banners
  if ((await prisma.banner.count()) === 0) {
    await prisma.banner.createMany({
      data: [
        { title: 'Rent instead of buying.', subtitle: 'Verified cameras, laptops & tools nearby.', ctaLabel: 'Explore gear', placement: BannerPlacement.HOME_HERO, bgStyle: 'navy', active: true },
        { title: 'Earn from your unused gear', subtitle: 'Keep 90% of every successful rental.', ctaLabel: 'Switch to Owner Mode', placement: BannerPlacement.OWNER_PROMO, bgStyle: 'orange', active: true },
      ],
    });
  }

  console.log('Seed complete. Demo Admin login: raghaw@usrexo.in / UsrexoAdmin@2026');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
