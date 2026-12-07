-- Real address of the main pickup pharmacy (applied to dev Supabase on 2026-12-07).
UPDATE orders.pickup_points
SET address = 'Cuadra 3 de Av. Matellini', district = 'Chorrillos'
WHERE code = 'local-principal';
