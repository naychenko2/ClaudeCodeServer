using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Tests.Services;

// Единая формула веса токенов (SpendTokenWeight): эффективные = вход + запись кэша + выход,
// чтение кэша весит 0; разбор строкового режима и делегирование SpendCostTiers.WeightOf.
public class SpendTokenModeTests
{
    [Fact]
    public void Формула_ЭффективныйБезЧтенияКэша()
    {
        // Эффективный вес: чтение кэша (100) в расчёт не берётся.
        Assert.Equal(10 + 5 + 20, SpendTokenWeight.Effective(10, 5, 20));
        // Проекция: CacheRead обнулён, Total = сумма компонент.
        var projection = SpendTokenWeight.Project(SpendTokenMode.Effective, 10, 5, 100, 20);
        Assert.Equal(0, projection.CacheRead);
        Assert.Equal(10 + 5 + 20, projection.Total);
        // Сумма компонент всегда равна Total — контракт бюджетов.
        Assert.Equal(projection.Input + projection.Output + projection.CacheRead + projection.CacheCreation,
            projection.Total);
        // Полный режим: все токены, включая чтение кэша.
        var full = SpendTokenWeight.Project(SpendTokenMode.Full, 10, 5, 100, 20);
        Assert.Equal(135, full.Total);
        Assert.Equal(full.Input + full.Output + full.CacheRead + full.CacheCreation, full.Total);
    }

    [Fact]
    public void ЭффективныеНеБольшеПолных_НаОднихДанных()
    {
        // На одних и тех же числах эффективный вес никогда не превышает полный
        // (разница ровно чтение кэша, которое неотрицательно).
        var cases = new (long In, long Out, long CacheRead, long CacheCreation)[]
        {
            (10, 5, 100, 20),
            (0, 0, 0, 0),
            (7, 3, 0, 0),
            (1_000_000, 500_000, 9_000_000, 1_000),
        };
        foreach (var (input, output, cacheRead, cacheCreation) in cases)
        {
            var effective = SpendTokenWeight.Effective(input, output, cacheCreation);
            var full = SpendTokenWeight.Full(input, output, cacheRead, cacheCreation);
            Assert.True(effective <= full,
                $"эффективный {effective} больше полного {full} на ({input},{output},{cacheRead},{cacheCreation})");
        }
    }

    [Fact]
    public void Project_ОтрицательныеТокеныКлампятсяВНоль()
    {
        // Сбой CLI может дать отрицательные токены: Project клампит каждую компоненту в 0,
        // эффективный вес не превышает полный и сумма компонент равна Total.
        var projection = SpendTokenWeight.Project(SpendTokenMode.Effective, -10, 5, -100, 20);
        Assert.Equal(0, projection.Input);
        Assert.Equal(5, projection.Output);
        Assert.Equal(0, projection.CacheRead);
        Assert.Equal(20, projection.CacheCreation);
        Assert.Equal(25, projection.Total);

        var full = SpendTokenWeight.Project(SpendTokenMode.Full, -10, -5, -100, -20);
        Assert.Equal(0, full.Total);
        Assert.Equal(full.Input + full.Output + full.CacheRead + full.CacheCreation, full.Total);
    }

    [Fact]
    public void TryParse_РазборРежимаИДефолт()
    {
        Assert.True(SpendTokenModes.TryParse(SpendTokenModes.Full, out var full));
        Assert.Equal(SpendTokenMode.Full, full);
        Assert.True(SpendTokenModes.TryParse(SpendTokenModes.Effective, out var effective));
        Assert.Equal(SpendTokenMode.Effective, effective);
        // Пустая строка и null — не режимы: false, разобранное значение — дефолт full.
        Assert.False(SpendTokenModes.TryParse("", out var empty));
        Assert.Equal(SpendTokenMode.Full, empty);
        Assert.False(SpendTokenModes.TryParse(null, out var nothing));
        Assert.Equal(SpendTokenMode.Full, nothing);
        // Обрезка и другой регистр — тоже не режимы (ключи строгие, ordinal).
        Assert.False(SpendTokenModes.TryParse("eff", out var shortKey));
        Assert.Equal(SpendTokenMode.Full, shortKey);
        Assert.False(SpendTokenModes.TryParse("Effective", out var upperKey));
        Assert.Equal(SpendTokenMode.Full, upperKey);
        Assert.False(SpendTokenModes.TryParse("bogus", out var unknown));
        Assert.Equal(SpendTokenMode.Full, unknown);
    }

    [Fact]
    public void Of_ВесПоСтроковомуКлючуРежима()
    {
        // Неизвестный или пустой ключ — дефолт full.
        Assert.Equal(135, SpendTokenWeight.Of(null, 10, 5, 100, 20));
        Assert.Equal(135, SpendTokenWeight.Of("bogus", 10, 5, 100, 20));
        Assert.Equal(135, SpendTokenWeight.Of(SpendTokenModes.Full, 10, 5, 100, 20));
        Assert.Equal(35, SpendTokenWeight.Of(SpendTokenModes.Effective, 10, 5, 100, 20));
    }

    [Fact]
    public void WeightOf_ДелегируетИЧислоНеМеняется()
    {
        // SpendCostTiers.WeightOf переведён на Core-формулу делегированием: числа прежние.
        Assert.Equal(31700, SpendTokenWeight.Full(1000, 200, 30000, 500));
        Assert.Equal(31700, SpendCostTiers.WeightOf(1000, 200, 30000, 500));
        Assert.Equal(SpendTokenWeight.Full(10, 5, 100, 20), SpendCostTiers.WeightOf(10, 5, 100, 20));
        Assert.Equal(0, SpendCostTiers.WeightOf(0, 0, 0, 0));
    }
}