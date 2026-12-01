class RateTable:
    def lookup(self, sku: str) -> int:
        return 1000 if sku.startswith("A") else 500


# self.rates is typed through the __init__ parameter: self.rates.lookup() resolves to RateTable.lookup.
class PricingService:
    def __init__(self, rates: RateTable):
        self.rates = rates

    def price(self, sku: str) -> int:
        return self.rates.lookup(sku)
