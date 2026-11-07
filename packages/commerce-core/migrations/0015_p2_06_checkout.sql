-- P2-06: guest checkout — order numbers.
--
-- Order numbers are generated from a single global sequence so
-- two concurrent orders can never collide on the per-store
-- UNIQUE(store_id, order_number). The format is ORD-000001;
-- the sequence is global, the uniqueness is per store.
--
-- Nothing else is new DDL here: placing an order reuses the
-- P1 tables (customers, customer_addresses, merchant_orders,
-- merchant_order_lines, carts, checkout_sessions,
-- checkout_lines). The cart moves active -> converted on order
-- placement (a plain UPDATE — carts carry no state machine;
-- see the P1-03 note). The checkout session keeps status
-- 'created' until P3 wires payment against it; no fake
-- payment intent is created in P2-06.

CREATE SEQUENCE IF NOT EXISTS order_number_seq;

GRANT USAGE, SELECT ON SEQUENCE order_number_seq TO commerce_app;
