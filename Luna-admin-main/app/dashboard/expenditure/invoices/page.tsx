"use client";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";

export default function InvoiceGeneratorPage() {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Invoice Generator</h1>
          <p className="text-gray-600 mt-1">Create, save and download invoices</p>
        </div>
        <Link
          href="/dashboard/expenditure"
          className="flex items-center gap-2 px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg transition-colors"
        >
          <ArrowLeft size={18} />
          Back to Finance
        </Link>
      </div>

      <iframe
        src="/invoice-generator/index.html"
        title="Invoice Generator"
        className="w-full rounded-xl border border-gray-200 bg-white"
        style={{ height: "calc(100vh - 180px)" }}
      />
    </div>
  );
}
