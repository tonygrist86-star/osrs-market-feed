import unittest
from market_scan import tax, is_tax_exempt, TAX_REGISTRY
class TaxTests(unittest.TestCase):
    def test_registry(self):
        self.assertEqual(len(TAX_REGISTRY["items"]),48)
        for item in TAX_REGISTRY["items"]:
            self.assertEqual(tax(item,1000),0)
    def test_examples(self):
        for item, price, fee in [(8013,500,0),(12934,140,2),(558,100,0),(554,49,0),(1436,49,0),(7936,50,1),(4151,2000000,40000),(20997,249999999,4999999),(20997,250000000,5000000),(20997,1000000000,5000000)]:
            with self.subTest(item=item,price=price):
                self.assertEqual(tax(item,price),fee)
        self.assertFalse(is_tax_exempt(7936))
if __name__ == "__main__":
    unittest.main()
