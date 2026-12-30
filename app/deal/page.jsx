// app/deal/page.jsx — the "Steal a Deal" offer and claim page. The address an
// ad for the campaign points to.
import DealClaim from "@/components/DealClaim";

export const metadata = {
  title: "Steal a Deal — SearchLLM.shop",
  description: "Shop for ₹3,000 or more through our partner link and claim a gift voucher. Conditions apply.",
};

export default function DealPage() {
  return <DealClaim />;
}
