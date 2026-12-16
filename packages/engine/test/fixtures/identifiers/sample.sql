SELECT order_id, customer_name FROM orders o
LEFT JOIN customers c ON c.id = o.customer_id
WHERE o.status = 'paid' AND o.total > 100
ORDER BY order_id DESC LIMIT 10;
