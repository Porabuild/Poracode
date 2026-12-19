package com.poracode.app.ui.richchat

import java.text.NumberFormat
import java.util.Currency
import kotlin.math.max
import kotlin.math.min
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * Data model and parser for `poracode-visual-v1` and `poracode-visual-v2` interactive data visuals.
 */
internal data class NativeVisualDocument(
    val title: String,
    val description: String?,
    val inputs: List<Input>,
    val blocks: List<Block>,
) {
    data class Input(
        val id: String,
        val label: String,
        val min: Double,
        val max: Double,
        val step: Double,
        val defaultValue: Double,
    )

    sealed interface Formula {
        data class Literal(val value: Double) : Formula
        data class InputRef(val id: String) : Formula
        data class Binary(val op: String, val lhs: Formula, val rhs: Formula) : Formula

        fun evaluate(inputs: Map<String, Double>): Double = when (this) {
            is Literal -> value
            is InputRef -> inputs[id] ?: 0.0
            is Binary -> {
                val a = lhs.evaluate(inputs)
                val b = rhs.evaluate(inputs)
                when (op) {
                    "add" -> a + b
                    "subtract" -> a - b
                    "multiply" -> a * b
                    "divide" -> if (b == 0.0) 0.0 else a / b
                    "min" -> min(a, b)
                    "max" -> max(a, b)
                    else -> 0.0
                }
            }
        }
    }

    data class ValueFormat(val style: String, val currency: String? = null) {
        fun format(value: Double): String {
            if (!value.isFinite()) return "—"
            return runCatching {
                when (style) {
                    "percent" -> NumberFormat.getPercentInstance().apply { maximumFractionDigits = 1 }.format(value)
                    "currency" -> NumberFormat.getCurrencyInstance().apply {
                        this@ValueFormat.currency?.let { code -> this.currency = Currency.getInstance(code) }
                    }.format(value)
                    else -> NumberFormat.getNumberInstance().apply { maximumFractionDigits = 2 }.format(value)
                }
            }.getOrElse { "%.2f".format(value) }
        }
    }

    sealed interface CellValue {
        data class TextCell(val text: String) : CellValue
        data class FormulaCell(val formula: Formula) : CellValue
    }

    data class OutputItem(val label: String, val value: Formula, val format: ValueFormat?)
    data class ChartSeries(val label: String, val values: List<Formula>)
    data class ChecklistItem(val id: String, val label: String, val checked: Boolean)
    data class DiagramNode(val id: String, val label: String, val detail: String?, val tone: String?)
    data class DiagramEdge(val from: String, val to: String, val label: String?)
    data class TabItem(val id: String, val label: String, val blocks: List<Block>)

    sealed interface Block {
        data class Outputs(val title: String?, val items: List<OutputItem>) : Block
        data class Table(val title: String?, val columns: List<Pair<String, ValueFormat?>>, val rows: List<List<CellValue>>) : Block
        data class Chart(val kind: String, val title: String?, val labels: List<String>, val series: List<ChartSeries>, val format: ValueFormat?) : Block
        data class TextBlock(val title: String?, val body: String) : Block
        data class Checklist(val title: String?, val items: List<ChecklistItem>) : Block
        data class Diagram(val title: String?, val nodes: List<DiagramNode>, val edges: List<DiagramEdge>) : Block
        data class Tabs(val title: String?, val items: List<TabItem>) : Block
    }

    companion object {
        private val json = Json { ignoreUnknownKeys = true }

        fun parse(language: String, source: String): NativeVisualDocument? {
            if (!(language.startsWith("poracode-visual-v1") || language.startsWith("poracode-visual-v2"))) return null
            if (source.toByteArray(Charsets.UTF_8).size > 64 * 1024) return null
            val root = runCatching { json.parseToJsonElement(source) as? JsonObject }.getOrNull() ?: return null
            val rawBlocks = root["blocks"] as? JsonArray ?: return null
            val blocks = rawBlocks.mapNotNull { parseBlock(it as? JsonObject) }
            if (blocks.isEmpty()) return null
            val title = language.dropWhile { !it.isWhitespace() }.trim()
            val inputs = (root["inputs"] as? JsonArray).orEmpty().mapNotNull { parseInput(it as? JsonObject) }
            return NativeVisualDocument(
                title = title,
                description = root.str("description"),
                inputs = inputs,
                blocks = blocks,
            )
        }

        private fun parseInput(obj: JsonObject?): Input? {
            if (obj == null) return null
            val id = obj.str("id")?.takeIf(String::isNotBlank) ?: return null
            val label = obj.str("label") ?: return null
            val min = obj.num("min") ?: return null
            val max = obj.num("max") ?: return null
            val step = obj.num("step")?.takeIf { it > 0.0 } ?: return null
            val value = obj.num("value") ?: return null
            if (max <= min) return null
            return Input(id, label, min, max, step, value)
        }

        private fun parseFormula(el: JsonElement?): Formula? {
            (el as? JsonPrimitive)?.doubleOrNull?.let { return Formula.Literal(it) }
            val obj = el as? JsonObject ?: return null
            obj.str("input")?.takeIf(String::isNotBlank)?.let { return Formula.InputRef(it) }
            val op = obj.str("op") ?: return null
            val args = obj["args"] as? JsonArray ?: return null
            if (args.size != 2) return null
            val lhs = parseFormula(args[0]) ?: return null
            val rhs = parseFormula(args[1]) ?: return null
            return Formula.Binary(op, lhs, rhs)
        }

        private fun parseFormat(el: JsonElement?): ValueFormat? {
            val obj = el as? JsonObject ?: return null
            val style = obj.str("style") ?: return null
            return ValueFormat(style, obj.str("currency"))
        }

        private fun parseBlock(obj: JsonObject?): Block? {
            if (obj == null) return null
            val title = obj.str("title")
            return when (obj.str("type")) {
                "outputs" -> {
                    val items = (obj["items"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val item = el as? JsonObject ?: return@mapNotNull null
                        val label = item.str("label") ?: return@mapNotNull null
                        val f = parseFormula(item["value"]) ?: return@mapNotNull null
                        OutputItem(label, f, parseFormat(item["format"]))
                    }
                    items.takeIf { it.isNotEmpty() }?.let { Block.Outputs(title, it) }
                }
                "table" -> {
                    val cols = (obj["columns"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val c = el as? JsonObject ?: return@mapNotNull null
                        val label = c.str("label") ?: return@mapNotNull null
                        label to parseFormat(c["format"])
                    }
                    val rows = (obj["rows"] as? JsonArray).orEmpty().mapNotNull { r ->
                        (r as? JsonArray)?.map { cell ->
                            if (cell is JsonPrimitive && cell.isString) CellValue.TextCell(cell.content)
                            else parseFormula(cell)?.let(CellValue::FormulaCell) ?: CellValue.TextCell("")
                        }
                    }
                    cols.takeIf { it.isNotEmpty() }?.let { Block.Table(title, it, rows) }
                }
                "chart" -> {
                    val kind = obj.str("kind") ?: "bar"
                    val labels = (obj["labels"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    val series = (obj["series"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val s = el as? JsonObject ?: return@mapNotNull null
                        val label = s.str("label") ?: return@mapNotNull null
                        val vals = (s["values"] as? JsonArray).orEmpty().mapNotNull(::parseFormula)
                        vals.takeIf { it.isNotEmpty() }?.let { ChartSeries(label, it) }
                    }
                    series.takeIf { it.isNotEmpty() }?.let { Block.Chart(kind, title, labels, it, parseFormat(obj["format"])) }
                }
                "text" -> obj.str("text")?.let { Block.TextBlock(title, it) }
                "checklist" -> {
                    val items = (obj["items"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val item = el as? JsonObject ?: return@mapNotNull null
                        val id = item.str("id") ?: return@mapNotNull null
                        val label = item.str("label") ?: return@mapNotNull null
                        ChecklistItem(id, label, (item["checked"] as? JsonPrimitive)?.booleanOrNull == true)
                    }
                    items.takeIf { it.isNotEmpty() }?.let { Block.Checklist(title, it) }
                }
                "diagram" -> {
                    val nodes = (obj["nodes"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val n = el as? JsonObject ?: return@mapNotNull null
                        val id = n.str("id") ?: return@mapNotNull null
                        val label = n.str("label") ?: return@mapNotNull null
                        DiagramNode(id, label, n.str("detail"), n.str("tone"))
                    }
                    val edges = (obj["edges"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val e = el as? JsonObject ?: return@mapNotNull null
                        val from = e.str("from") ?: return@mapNotNull null
                        val to = e.str("to") ?: return@mapNotNull null
                        DiagramEdge(from, to, e.str("label"))
                    }
                    nodes.takeIf { it.isNotEmpty() }?.let { Block.Diagram(title, it, edges) }
                }
                "tabs" -> {
                    val tabs = (obj["tabs"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val tab = el as? JsonObject ?: return@mapNotNull null
                        val id = tab.str("id") ?: return@mapNotNull null
                        val label = tab.str("label") ?: return@mapNotNull null
                        val sub = (tab["blocks"] as? JsonArray).orEmpty().mapNotNull { parseBlock(it as? JsonObject) }
                        sub.takeIf { it.isNotEmpty() }?.let { TabItem(id, label, it) }
                    }
                    tabs.takeIf { it.isNotEmpty() }?.let { Block.Tabs(title, it) }
                }
                else -> null
            }
        }

        private fun JsonObject.str(key: String): String? =
            (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

        private fun JsonObject.num(key: String): Double? =
            (this[key] as? JsonPrimitive)?.doubleOrNull
    }
}
